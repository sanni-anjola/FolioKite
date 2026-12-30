import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { ImagePlus, PenLine, Type, Undo2, X } from 'lucide-react'
import type { Artwork } from '@foliokite/client'

export type Stamp = Artwork & { width: number; height: number }
type Point = [number, number]
type Mode = 'Draw' | 'Type' | 'Import'
const ink = '#0a1c30'

function drawing(strokes: Point[][], width: number): Stamp {
  let l = 480,
    r = 0,
    t = 160,
    b = 0
  for (const line of strokes)
    for (const [x, y] of line) {
      l = Math.min(l, x - 4)
      r = Math.max(r, x + 4)
      t = Math.min(t, y - 4)
      b = Math.max(b, y + 4)
    }
  const w = r - l,
    h = b - t
  const factor = Math.min(width / w, 56 / h)
  return {
    kind: 'ink',
    width: w * factor,
    height: h * factor,
    strokes: strokes.map((line) => line.map(([x, y]) => [(x - l) / w, (y - t) / h])),
  }
}

// Trim the signature to ink and keep the original alpha. For photographed
// signatures remove white paper so it doesn't cover printed lines.
function picture(canvas: HTMLCanvasElement, width: number): Stamp {
  const c = canvas.getContext('2d')!
  const w = canvas.width,
    h = canvas.height
  const pixels = c.getImageData(0, 0, w, h)
  let l = w,
    r = -1,
    t = h,
    b = -1
  for (let i = 0; i < pixels.data.length; i += 4) {
    const d = pixels.data
    const light = Math.min(d[i], d[i + 1], d[i + 2])
    if (light > 200) d[i + 3] *= Math.max(0, (245 - light) / 45)
    if (d[i + 3] < 8) continue
    const x = (i / 4) % w,
      y = Math.floor(i / 4 / w)
    l = Math.min(l, x)
    r = Math.max(r, x)
    t = Math.min(t, y)
    b = Math.max(b, y)
  }
  if (r <= l || b <= t) throw Error('No visible signature found. Try darker ink.')
  canvas.width = r - l + 1
  canvas.height = b - t + 1
  c.putImageData(pixels, -l, -t)
  const factor = Math.min(width / canvas.width, 56 / canvas.height)
  const png = canvas.toDataURL('image/png').split(',')[1]
  if (png.length > 4 * 1024 * 1024) throw Error('Choose a smaller image.')
  return { kind: 'image', png, width: canvas.width * factor, height: canvas.height * factor }
}

async function imported(file: File, width: number) {
  if (file.size > 12 * 1024 * 1024 || !['image/png', 'image/jpeg'].includes(file.type))
    throw Error('Choose a PNG or JPEG up to 12 MB.')
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    if (img.naturalWidth * img.naturalHeight > 24e6)
      throw Error('Crop the image to the signature and try again.')
    const canvas = document.createElement('canvas')
    const factor = Math.min(1, 1536 / img.naturalWidth, 900 / img.naturalHeight)
    canvas.width = Math.max(1, Math.round(img.naturalWidth * factor))
    canvas.height = Math.max(1, Math.round(img.naturalHeight * factor))
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
    return picture(canvas, width)
  } finally {
    URL.revokeObjectURL(url)
  }
}

const script = 'italic 100px "Snell Roundhand", "Segoe Script", cursive'
function typed(text: string, width: number) {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')!
  ctx.font = script
  const measure = ctx.measureText(text)
  const scale = Math.min(1, 1460 / (measure.width + 100))
  canvas.width = Math.ceil((measure.width + 100) * scale)
  canvas.height = Math.ceil(220 * scale)
  ctx.scale(scale, scale)
  ctx.font = script
  ctx.fillStyle = ink
  ctx.fillText(text, 40, 142)
  return picture(canvas, width)
}

export function SignatureDialog({
  initials,
  close,
  choose,
}: {
  initials: boolean
  close: () => void
  choose: (a: Stamp) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<Mode>(initials ? 'Type' : 'Draw')
  const [lines, setLines] = useState<Point[][]>([])
  const [name, setName] = useState('')
  const [image, setImage] = useState<Stamp>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const active = useRef<number>(undefined)
  const title = initials ? 'Add initials' : 'Add visible signature'
  const width = initials ? 65 : 148
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLInputElement>('input[type=text]')?.focus()
    return () => dialog.close()
  }, [])
  const point = (e: PointerEvent<SVGSVGElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect()
    return [
      Math.max(0, Math.min(480, ((e.clientX - rect.left) * 480) / rect.width)),
      Math.max(0, Math.min(160, ((e.clientY - rect.top) * 160) / rect.height)),
    ]
  }
  const complete = () => {
    try {
      const stamp =
        mode === 'Draw'
          ? drawing(lines, width)
          : mode === 'Type'
            ? typed(name.trim(), width)
            : image
      if (!stamp || stamp.width < 1 || stamp.height < 1) throw Error('Use a larger signature.')
      choose(stamp)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const ready = mode === 'Draw' ? lines.length > 0 : mode === 'Type' ? !!name.trim() : !!image
  return (
    <dialog className="signatureDialog" ref={ref} aria-label={title} onCancel={close}>
      <section>
        <div className="row">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close signature" onClick={close}>
            <X />
          </button>
        </div>
        <div className="signatureModes">
          {(['Draw', 'Type', 'Import'] as const).map((m, i) => {
            const Icon = [PenLine, Type, ImagePlus][i]
            return (
              <button
                key={m}
                aria-pressed={mode === m}
                onClick={() => {
                  setMode(m)
                  setError('')
                }}
              >
                <Icon />
                {m}
              </button>
            )
          })}
        </div>
        {mode === 'Draw' ? (
          <div className="inkPad">
            {!lines.length && <span>Draw here with a mouse, pen or finger</span>}
            <svg
              viewBox="0 0 480 160"
              aria-label="Draw signature"
              onPointerDown={(e) => {
                if (active.current !== undefined || e.button !== 0) return
                e.currentTarget.setPointerCapture(e.pointerId)
                active.current = e.pointerId
                const p = point(e)
                setLines((old) => [...old, [p, p]])
              }}
              onPointerMove={(e) => {
                if (active.current !== e.pointerId) return
                const p = point(e)
                setLines((old) => [...old.slice(0, -1), [...old.at(-1)!, p]])
              }}
              onLostPointerCapture={() => (active.current = undefined)}
            >
              {lines.map((l, i) => (
                <polyline
                  key={i}
                  points={l.join(' ')}
                  stroke={ink}
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  fill="none"
                />
              ))}
            </svg>
          </div>
        ) : mode === 'Type' ? (
          <input
            type="text"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            placeholder={initials ? 'Your initials' : 'Your name'}
            aria-label={initials ? 'Your initials' : 'Your name'}
            maxLength={initials ? 8 : 60}
            className="inkPad scriptPad"
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setError('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && ready) complete()
            }}
          />
        ) : (
          <label className="inkPad imagePad">
            <input
              type="file"
              aria-label="Choose signature image"
              accept="image/png,image/jpeg"
              disabled={loading}
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (!file) return
                e.target.value = ''
                setError('')
                setLoading(true)
                setImage(undefined)
                try {
                  setImage(await imported(file, width))
                } catch (e) {
                  setError(e instanceof Error ? e.message : 'Couldn’t open this image.')
                } finally {
                  setLoading(false)
                }
              }}
            />
            {image?.kind === 'image' ? (
              <img alt="Signature preview" src={'data:image/png;base64,' + image.png} />
            ) : (
              <>
                <ImagePlus />
                <strong>{loading ? 'Loading…' : 'Choose PNG or JPEG'}</strong>
              </>
            )}
          </label>
        )}
        <div className="signatureHint">
          {mode === 'Draw' ? (
            <>
              <button disabled={!lines.length} onClick={() => setLines(lines.slice(0, -1))}>
                <Undo2 />
                Undo stroke
              </button>
              <button disabled={!lines.length} onClick={() => setLines([])}>
                Clear
              </button>
            </>
          ) : mode === 'Type' ? (
            'A typed mark will be placed as artwork.'
          ) : (
            'White backgrounds are removed. Check the preview before placing.'
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <p>
          This adds a visible mark to your PDF. It doesn’t verify your identity or apply a digital
          certificate.
        </p>
        <div className="signatureActions">
          <button className="toolBtn" onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={!ready || loading} onClick={complete}>
            Place {initials ? 'initials' : 'signature'}
          </button>
        </div>
      </section>
    </dialog>
  )
}
