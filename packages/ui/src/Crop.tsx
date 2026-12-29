import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { Shrink } from 'lucide-react'
import type { Edges, Output, PageBox, Reader, Task } from '@foliokite/client'
import { coordinates } from './Review'
import { doneText } from './Changes'
import { ToolPanel, useSpan, type Span } from './ToolPanel'

// Clockwise from the left, as in the engine.
const sides = ['left', 'top', 'right', 'bottom'] as const
type Side = (typeof sides)[number]
const least = 0.04
const whole: Edges = { left: 0, top: 0, right: 0, bottom: 0 }
const opposite: Record<Side, Side> = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }

export function useCrop() {
  const [edges, setEdges] = useState(whole)
  const [span, setSpan] = useState<Span>()
  return {
    edges,
    span,
    setSpan,
    set(next: Partial<Edges>) {
      setEdges((old) => {
        const result = { ...old }
        for (const side of sides) {
          const value = next[side]
          if (value === undefined || !Number.isFinite(value)) continue
          result[side] = Math.max(0, Math.min(value, 1 - least - result[opposite[side]]))
        }
        return result
      })
    },
    reset: () => setEdges(whole),
    any: sides.some((side) => edges[side] > 0),
  }
}
type Draft = ReturnType<typeof useCrop>

const handles: Side[][] = [
  ['left', 'top'],
  ['top'],
  ['top', 'right'],
  ['right'],
  ['right', 'bottom'],
  ['bottom'],
  ['bottom', 'left'],
  ['left'],
]
/** What stays of a page, with handles to change it. */
export function CropLayer({
  draft,
  n,
  turns,
  fixed,
}: {
  draft: Draft
  n: number
  turns: number
  /** The pages are cropped already, so this only shows how. */
  fixed: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<{ sides: Side[]; from: [number, number]; edges: Edges }>(undefined)
  if (!draft.span || n < draft.span.from || n > draft.span.to) return null
  const { left, top, right, bottom } = draft.edges
  const point = (e: PointerEvent) =>
    coordinates(ref.current!, { width: 1, height: 1 }, turns)(e.clientX, e.clientY)
  const begin = (e: PointerEvent<HTMLElement>, sides: Side[]) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { sides, from: point(e), edges: draft.edges }
  }
  const move = (e: PointerEvent) => {
    const d = drag.current
    if (!d) return
    const [x, y] = point(e)
    if (d.sides.length) {
      const at: Edges = { left: x, top: y, right: 1 - x, bottom: 1 - y }
      draft.set(Object.fromEntries(d.sides.map((side) => [side, at[side]])))
    } else {
      // Move the whole frame and keep its size.
      const dx = Math.max(-d.edges.left, Math.min(d.edges.right, x - d.from[0]))
      const dy = Math.max(-d.edges.top, Math.min(d.edges.bottom, y - d.from[1]))
      const next = {
        left: d.edges.left + dx,
        right: d.edges.right - dx,
        top: d.edges.top + dy,
        bottom: d.edges.bottom - dy,
      }
      // Give way first, so that neither edge is held back by the other.
      draft.set(dx > 0 ? { right: next.right } : { left: next.left })
      draft.set(dy > 0 ? { bottom: next.bottom } : { top: next.top })
      draft.set(next)
    }
  }
  const end = () => {
    drag.current = undefined
  }
  const events = { onPointerMove: move, onLostPointerCapture: end }
  return (
    <div className={'cropLayer' + (fixed ? ' fixed' : '')} ref={ref} aria-hidden>
      <div
        className="cropFrame"
        style={{
          left: left * 100 + '%',
          top: top * 100 + '%',
          right: right * 100 + '%',
          bottom: bottom * 100 + '%',
        }}
        onPointerDown={(e) => begin(e, [])}
        {...events}
      >
        {!fixed &&
          handles.map((sides) => (
            <span
              key={sides.join()}
              className="cropHandle"
              data-sides={sides.join(' ')}
              onPointerDown={(e) => begin(e, sides)}
              {...events}
            />
          ))}
      </div>
    </div>
  )
}

/** Where the content of a drawn page starts and ends. */
function content(canvas: HTMLCanvasElement): Edges | undefined {
  const { width: w, height: h } = canvas
  const { data } = canvas.getContext('2d')!.getImageData(0, 0, w, h)
  let [l, t, r, b] = [w, h, -1, -1]
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      // The first pixel stands for the paper.
      const off = [0, 1, 2].some((k) => Math.abs(data[i + k] - data[k]) > 24)
      if (!off) continue
      l = Math.min(l, x)
      r = Math.max(r, x)
      t = Math.min(t, y)
      b = Math.max(b, y)
    }
  if (r < 0) return undefined
  const air = 0.02
  const keep = (n: number) => Math.max(0, n - air)
  return {
    left: keep(l / w),
    top: keep(t / h),
    right: keep(1 - (r + 1) / w),
    bottom: keep(1 - (b + 1) / h),
  }
}

/** The empty edges that all these pages share, so no page loses anything. */
async function shared(
  reader: Reader,
  { from, to }: Span,
  signal: AbortSignal,
  step: (n: number) => void,
) {
  let least: Edges | undefined
  for (let n = from; n <= to; n++) {
    step(n)
    const canvas = await reader.picture(n, { side: 700 }, signal)
    const found = content(canvas)
    canvas.width = canvas.height = 0
    signal.throwIfAborted()
    if (!found) continue
    for (const side of sides) if (least) found[side] = Math.min(found[side], least[side])
    least = found
    // Nothing is left to trim, whatever the other pages hold.
    if (!sides.some((side) => found[side])) break
  }
  return least
}

const inch = 25.4 / 72
export function CropPanel({
  draft,
  reader,
  page,
  pages,
  size,
  turns,
  prepare,
  redact,
  ...panel
}: {
  draft: Draft
  reader?: Reader
  page: number
  pages: number
  /** The current page in points, before any turn made here. */
  size?: PageBox
  turns: number
  prepare: (task: Task) => void
  redact?: () => void
  output?: Output
  saved: boolean
  save: () => void
  next: () => void
  reset: () => void
  close: () => void
}) {
  const { span, picker } = useSpan(page, pages, 'all')
  const [message, setMessage] = useState('')
  const [typing, setTyping] = useState<{ side: Side; text: string }>()
  // The layer on the page needs to know, too. A result keeps its own pages.
  useEffect(() => {
    if (!panel.output) draft.setSpan(span)
  }, [span?.from, span?.to, !panel.output])
  const job = useRef<AbortController>(undefined)
  const [checking, setChecking] = useState<number>()
  const stop = () => {
    job.current?.abort()
    setChecking(undefined)
  }
  // Another choice of pages, or closing the panel, ends the search.
  useEffect(() => {
    setMessage('')
    return stop
  }, [reader, span?.from, span?.to])
  const trim = async () => {
    if (!reader || !span) return
    const { signal } = (job.current = new AbortController())
    const one = span.from === span.to
    setMessage('')
    try {
      const found = await shared(reader, span, signal, setChecking)
      if (!found) setMessage(one ? 'This page looks empty.' : 'These pages look empty.')
      else if (!sides.some((side) => found[side]))
        setMessage(one ? 'This page has no empty edges.' : 'These pages share no empty edges.')
      else {
        draft.reset()
        draft.set(found)
      }
    } catch {
      if (!signal.aborted) setMessage('Couldn’t read a page. Drag the frame instead.')
    } finally {
      if (!signal.aborted) setChecking(undefined)
    }
  }
  const length = (side: Side) =>
    size ? (side === 'left' || side === 'right' ? size.width : size.height) * inch : 0
  const kept =
    size &&
    [
      size.width * (1 - draft.edges.left - draft.edges.right),
      size.height * (1 - draft.edges.top - draft.edges.bottom),
    ].map((n) => Math.round(n * inch))
  if (kept && turns % 2) kept.reverse()
  return (
    <ToolPanel
      title="Crop pages"
      done={doneText('crop')}
      {...panel}
      result={<p>Switch between Before and After to check the edges of each page.</p>}
    >
      <p>Drag the frame on the page to choose what stays visible.</p>
      {picker}
      <button
        className="secondary wide"
        disabled={!reader || !span}
        onClick={checking === undefined ? () => void trim() : stop}
      >
        <Shrink />
        {checking === undefined ? 'Trim empty edges' : 'Stop trimming'}
      </button>
      {checking !== undefined && span && (
        <small role="status">
          Checking page {checking} of {span.to}…
        </small>
      )}
      {message && <p role="alert">{message}</p>}
      {size && (
        <div className="cropSides">
          {sides.map((name, i) => {
            // The page can be turned on screen, so its left can be its top.
            const side = sides[(i - turns + 4) % 4]
            const mm = Math.round(draft.edges[side] * length(side) * 10) / 10
            return (
              <label key={name}>
                {name[0].toUpperCase() + name.slice(1)} (mm)
                <input
                  type="text"
                  inputMode="decimal"
                  value={typing?.side === side ? typing.text : mm}
                  onChange={(e) => {
                    setTyping({ side, text: e.target.value })
                    draft.set({ [side]: Number(e.target.value.replace(',', '.')) / length(side) })
                  }}
                  onBlur={() => setTyping(undefined)}
                />
              </label>
            )
          })}
        </div>
      )}
      <p className="kept">
        {kept && (
          <>
            Page {page} becomes{' '}
            <b>
              {kept[0]} × {kept[1]} mm
            </b>
          </>
        )}
        <button className="textLink" disabled={!draft.any} onClick={draft.reset}>
          Reset
        </button>
      </p>
      <button
        className="primary full"
        disabled={!draft.any || !span || checking !== undefined}
        onClick={() => span && prepare({ kind: 'crop', ...draft.edges, ...span })}
      >
        Crop {span && span.from === span.to ? 'page' : 'pages'}
      </button>
      <small className="hint">
        Cropping hides the edges. They stay in the file, and others can bring them back.{' '}
        {redact && (
          <button className="textLink" onClick={redact}>
            Use Redact to remove something
          </button>
        )}
      </small>
    </ToolPanel>
  )
}
