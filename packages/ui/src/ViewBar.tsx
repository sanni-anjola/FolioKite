import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowLeftToLine,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  Columns4,
  Expand,
  Maximize,
  Minus,
  MoveHorizontal,
  MoveVertical,
  Plus,
  RectangleVertical,
  RotateCw,
  X,
} from 'lucide-react'
import { hint, letters, mod } from './keys'
import { maxZoom, minZoom, nextZoom, type Paper, type View } from './layout'

const fits = [
  ['width', 'Fit width', MoveHorizontal],
  ['height', 'Fit height', MoveVertical],
  ['page', 'Fit page', Maximize],
] as const
const layouts = [
  [1, 'One page', RectangleVertical],
  [2, 'Two pages', Columns2],
  [4, 'Four pages', Columns4],
] as const

const papers = [
  ['original', 'Original'],
  ['sepia', 'Sepia'],
  ['night', 'Night'],
] as const

type Props = {
  view: View
  /** The zoom on screen, whether the reader picked it or a fit did. */
  zoom: number
  look: (next: Partial<View>) => void
  zoomTo: (zoom: number) => void
  turnView: () => void
  enterFull: () => void
  paper: Paper
  setPaper: (paper: Paper) => void
  /** Whether editing shows the original colors for now. */
  plain: boolean
}

function Choice({
  label,
  options,
}: {
  label: string
  options: { name: string; on: boolean; pick: () => void }[]
}) {
  return (
    <div className="viewChoice">
      <span>{label}</span>
      <div className="scope" role="group" aria-label={label}>
        {options.map(({ name, on, pick }) => (
          <button key={name} aria-pressed={on} onClick={pick}>
            {name}
          </button>
        ))}
      </div>
    </div>
  )
}

function ViewMenu({
  view,
  zoom,
  look,
  zoomTo,
  turnView,
  enterFull,
  paper,
  setPaper,
  plain,
}: Props) {
  const percent = Math.round(zoom * 100)
  const [text, setText] = useState<string>()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => root.current?.focus(), [])
  const commit = () => {
    const value = Number(text)
    if (text && value) zoomTo(value / 100)
    setText(undefined)
  }
  return (
    <div className="viewMenu" role="dialog" aria-label="View" tabIndex={-1} ref={root}>
      <div className="viewZoom">
        <input
          type="range"
          aria-label="Zoom"
          min={minZoom * 100}
          max={maxZoom * 100}
          step={5}
          value={Math.min(maxZoom * 100, Math.max(minZoom * 100, percent))}
          onChange={(e) => zoomTo(Number(e.target.value) / 100)}
        />
        <label>
          <input
            type="text"
            inputMode="numeric"
            aria-label="Zoom percent"
            value={text ?? percent}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setText(e.target.value.replace(/\D/g, '').slice(0, 3))}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit()
            }}
          />
          %
        </label>
      </div>
      <div className="viewTiles four" role="group" aria-label="Fit">
        {fits.map(([fit, name, Icon]) => (
          <button key={fit} aria-pressed={view.fit === fit} onClick={() => look({ fit })}>
            <Icon />
            {name}
          </button>
        ))}
        <button aria-pressed={!view.fit && view.zoom === 1} onClick={() => zoomTo(1)}>
          <b aria-hidden>1:1</b>
          Actual size
        </button>
      </div>
      <div className="viewTiles" role="group" aria-label="Pages side by side">
        {layouts.map(([columns, name, Icon]) => (
          <button
            key={columns}
            aria-pressed={view.columns === columns}
            // Keep the pages in sight: a chosen zoom rarely suits another layout.
            onClick={() => look({ columns, fit: view.fit ?? 'width' })}
          >
            <Icon />
            {name}
          </button>
        ))}
      </div>
      <Choice
        label="Scrolling"
        options={[
          { name: 'Continuous', on: !view.paged, pick: () => look({ paged: false }) },
          { name: 'Page by page', on: view.paged, pick: () => look({ paged: true }) },
        ]}
      />
      {view.columns === 2 && (
        <Choice
          label="First page"
          options={[
            { name: 'On its own', on: view.cover, pick: () => look({ cover: true }) },
            { name: 'Paired', on: !view.cover, pick: () => look({ cover: false }) },
          ]}
        />
      )}
      <Choice
        label={plain ? 'Page color when reading' : 'Page color'}
        options={papers.map(([id, name]) => ({
          name,
          on: paper === id,
          pick: () => setPaper(id),
        }))}
      />
      <div className="viewActions">
        <button
          onClick={turnView}
          title="Turns the page on screen only. The file stays the same. (R)"
        >
          <RotateCw />
          Rotate view
        </button>
        <button onClick={enterFull}>
          <Expand />
          Full screen
        </button>
      </div>
    </div>
  )
}

export function ViewBar({
  page,
  pages,
  last,
  go,
  turn,
  back,
  pageInput,
  open,
  setOpen,
  exitFull,
  children,
  ...props
}: Props & {
  page: number
  pages: number
  /** Whether the current row of pages is the first or the last one. */
  last: { start: boolean; end: boolean }
  go: (n: number) => void
  turn: (direction: 1 | -1) => unknown
  back?: () => void
  pageInput: RefObject<HTMLInputElement | null>
  open: boolean
  setOpen: (open: boolean) => void
  /** Present in full screen. */
  exitFull?: () => void
  children?: ReactNode
}) {
  const { zoom, zoomTo } = props
  const [input, setInput] = useState<string>()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])
  return (
    <div className="viewDock" ref={root}>
      {open && <ViewMenu {...props} />}
      <div className="viewBar" role="group" aria-label="Page and zoom">
        {back && (
          <>
            <button
              className="icon"
              aria-label="Back to previous location"
              title="Back to previous location"
              onClick={back}
            >
              <ArrowLeftToLine />
            </button>
            <span className="divider" />
          </>
        )}
        <button
          className="icon"
          aria-label="Previous page"
          title={hint('Previous page', '←')}
          disabled={last.start}
          onClick={() => turn(-1)}
        >
          <ChevronLeft />
        </button>
        <label className="pageEntry">
          <input
            ref={pageInput}
            aria-label="Page number"
            title={letters.on ? hint('Go to page', 'G') : 'Go to page'}
            inputMode="numeric"
            style={{ width: String(pages).length + 1.2 + 'ch' }}
            value={input ?? page}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setInput(e.target.value.replace(/\D/g, '').slice(0, 10))}
            onBlur={() => {
              if (input && Number(input) !== page) go(Number(input))
              setInput(undefined)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
          />
          / {pages}
        </label>
        <button
          className="icon"
          aria-label="Next page"
          title={hint('Next page', '→')}
          disabled={last.end}
          onClick={() => turn(1)}
        >
          <ChevronRight />
        </button>
        <span className="divider" />
        <button
          className="icon"
          aria-label="Zoom out"
          title={hint('Zoom out', mod + ' −')}
          disabled={zoom <= minZoom}
          onClick={() => zoomTo(nextZoom(zoom, -1))}
        >
          <Minus />
        </button>
        <button
          className="percent"
          aria-expanded={open}
          aria-haspopup="dialog"
          title="Zoom and page view"
          onClick={() => setOpen(!open)}
        >
          {Math.round(zoom * 100)}%
          <ChevronUp />
        </button>
        <button
          className="icon"
          aria-label="Zoom in"
          title={hint('Zoom in', mod + ' +')}
          disabled={zoom >= maxZoom}
          onClick={() => zoomTo(nextZoom(zoom, 1))}
        >
          <Plus />
        </button>
        {children}
        {exitFull && (
          <>
            <span className="divider" />
            <button className="toolBtn" onClick={exitFull}>
              <X />
              Exit full screen
            </button>
          </>
        )}
      </div>
    </div>
  )
}
