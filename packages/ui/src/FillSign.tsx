import { useRef, useState, type PointerEvent } from 'react'
import {
  CalendarDays,
  Check,
  Copy,
  Minus,
  PenLine,
  Plus,
  Signature,
  Stamp as StampIcon,
  Trash2,
  Type,
  Undo2,
  WholeWord,
  X,
} from 'lucide-react'
import type { PageMark } from '@foliokite/client'
import type { Stamp } from './SignatureDialog'
import { StampArt } from './StampArt'
import { hint, mod } from './keys'
import { PanelHead } from './ToolsPanel'
import { past, type Past } from './past'
import './fill-sign.css'

type Tool = 'Text' | 'Date' | 'Tick' | 'Cross' | 'Signature' | 'Initials' | 'Stamp'
type Entry = { id: number; mark: PageMark; w: number; h: number }
const tools = [
  ['Text', Type],
  ['Date', CalendarDays],
  ['Tick', Check],
  ['Cross', X],
  ['Initials', WholeWord],
  ['Signature', Signature],
  ['Stamp', StampIcon],
] as const
const clamp = (x: number, max: number) => Math.max(0, Math.min(x, max))
const blank = (v: Entry) => v.mark.kind === 'text' && !v.mark.text.trim()
function bound(entry: Entry, x: number, y: number, width: number) {
  const { mark, w, h } = entry
  const factor = Math.min(
    w / mark.width,
    h / mark.height,
    Math.max(5 / Math.min(mark.width, mark.height), width / mark.width),
  )
  const size = { width: mark.width * factor, height: mark.height * factor }
  return {
    ...entry,
    mark: { ...mark, ...size, x: clamp(x, w - size.width), y: clamp(y, h - size.height) },
  }
}

let measure: CanvasRenderingContext2D | null
function textArt(text: string, height = 18): Stamp {
  measure ??= document.createElement('canvas').getContext('2d')
  if (measure) measure.font = height / 1.2 + 'px FolioText, Arial, sans-serif'
  return {
    kind: 'text',
    text,
    height,
    width: Math.max(2, measure?.measureText(text || 'Type here').width ?? 80),
  }
}
const original: Entry[] = []
/** Everything about the drafts that undoing a later step has to bring back. */
export type MarkState = { items: Entry[]; saved: Entry[]; history: Past<Entry[]>[] }
const nothing: MarkState = { items: original, saved: original, history: [] }
export const markCount = (state: MarkState) => state.items.filter((v) => !blank(v)).length

export function useMarks(go: (page: number) => void) {
  const [active, enable] = useState(false)
  const [tool, setTool] = useState<Tool>()
  const [dialog, open] = useState<'Initials' | 'Signature' | 'Stamp'>()
  const [stamp, setStamp] = useState<Stamp>()
  const [items, setItems] = useState(original)
  const [history, remember] = useState<Past<Entry[]>[]>([])
  const [saved, setSaved] = useState(original)
  const [selected, select] = useState<number>()
  const [editing, edit] = useState<number>()
  const [error, warn] = useState('')
  const serial = useRef(0)
  const latest = useRef(items)
  const current = items.find((v) => v.id === selected)
  const edited = useRef(false)
  const replace = (next: Entry[]) => {
    latest.current = next
    setItems(next)
  }
  const commit = (next: Entry[]) => {
    const before = past(latest.current)
    remember((old) => [...old.slice(-49), before])
    replace(next)
    warn('')
  }
  const clear = () => {
    select(undefined)
    edit(undefined)
    setTool(undefined)
    setStamp(undefined)
    warn('')
  }
  const choose = (next: Tool) => {
    clear()
    if (next === 'Initials' || next === 'Signature' || next === 'Stamp') open(next)
    else setTool(next)
  }
  const ready = (art: Stamp) => {
    setStamp(art)
    setTool(dialog)
    open(undefined)
  }
  const add = (entry: Entry) => {
    if (latest.current.length >= 2000) {
      warn('Save and reopen this copy before adding more marks.')
      return
    }
    commit([...latest.current, entry])
    select(entry.id)
    if (blank(entry)) {
      edited.current = true
      edit(entry.id)
    }
  }
  const place = (page: number, turns: number, x: number, y: number, w: number, h: number) => {
    if (!tool) {
      clear()
      return
    }
    let art: Stamp
    if (stamp) art = stamp
    else if (tool === 'Tick' || tool === 'Cross')
      art = { kind: tool === 'Tick' ? 'tick' : 'cross', width: 17, height: 17 }
    else art = textArt(tool === 'Date' ? new Date().toLocaleDateString() : '')
    const entry = { id: ++serial.current, mark: { ...art, page, turns, x, y }, w, h }
    clear()
    add(bound(entry, x - (art.kind === 'text' ? 0 : art.width / 2), y - art.height / 2, art.width))
  }
  const change = (e: Entry, record = true) => {
    const next = latest.current.map((v) => (v.id === e.id ? e : v))
    if (record) commit(next)
    else replace(next)
  }
  const startText = (e: Entry) => {
    if (e.mark.kind !== 'text') return
    clear()
    select(e.id)
    edit(e.id)
    edited.current = false
  }
  const finishText = () => {
    const entry = latest.current.find((v) => v.id === editing)
    edit(undefined)
    if (entry && blank(entry)) {
      const prior = history.at(-1)?.was
      if (prior && !prior.some((v) => v.id === entry.id)) {
        replace(prior)
        remember((h) => h.slice(0, -1))
      } else replace(latest.current.filter((v) => v !== entry))
      select(undefined)
    }
  }
  const write = (e: Entry, text: string) => {
    const art = textArt(text, e.mark.height)
    const mark = { ...e.mark, ...art }
    const factor = Math.min(1, e.w / art.width)
    change(
      {
        ...e,
        mark: {
          ...mark,
          width: art.width * factor,
          height: art.height * factor,
          x: clamp(mark.x, e.w - art.width * factor),
          y: clamp(mark.y, e.h - art.height * factor),
        },
      },
      !edited.current,
    )
    edited.current = true
  }
  const undo = () => {
    const prev = history.at(-1)?.was
    if (!prev) return
    const changed = prev.find((v) => !items.includes(v)) ?? items.find((v) => !prev.includes(v))
    clear()
    remember(history.slice(0, -1))
    replace(prev)
    if (changed) go(changed.mark.page)
  }
  const move = (dx: number, dy: number, factor = 1) => {
    if (!current) return
    const m = current.mark
    change(bound(current, m.x + dx, m.y + dy, m.width * factor))
  }
  const duplicate = () => {
    if (!current) return
    const m = current.mark
    add(bound({ ...current, id: ++serial.current }, m.x + 12, m.y + m.height + 6, m.width))
  }
  const remove = () => {
    if (!current) return
    commit(latest.current.filter((v) => v.id !== current.id))
    clear()
  }
  const close = () => {
    clear()
    enable(false)
  }
  const key = (e: KeyboardEvent) => {
    if (!active) return false
    if (e.key === 'Escape') {
      e.preventDefault()
      if (editing !== undefined) finishText()
      else if (tool || current) clear()
      else close()
      return true
    }
    if (e.target instanceof HTMLInputElement && !(e.metaKey || e.ctrlKey)) return false
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      if (editing !== undefined) return false
      e.preventDefault()
      undo()
      return true
    }
    if (!current || editing !== undefined) return false
    const d = e.shiftKey ? 10 : 1
    if (e.key === 'Delete' || e.key === 'Backspace') remove()
    else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') duplicate()
    else if (e.key === 'ArrowLeft') move(-d, 0)
    else if (e.key === 'ArrowRight') move(d, 0)
    else if (e.key === 'ArrowUp') move(0, -d)
    else if (e.key === 'ArrowDown') move(0, d)
    else return false
    e.preventDefault()
    return true
  }
  return {
    items,
    active,
    tool,
    dialog,
    stamp,
    current,
    editing,
    error,
    canUndo: !!history.length,
    /** When the change was made that undo takes back. */
    changedAt: history.at(-1)?.at,
    dirty: items !== saved && !!(items.length || saved.length),
    has: items.some((v) => !blank(v)),
    start() {
      enable(true)
      if (!items.length) choose('Text')
    },
    again() {
      if (!current) return
      clear()
      setTool(current.mark.kind === 'stamp' ? 'Stamp' : 'Signature')
      setStamp(current.mark)
    },
    close,
    state: (): MarkState => ({ items, saved, history }),
    restore(state: MarkState = nothing) {
      clear()
      replace(state.items)
      setSaved(state.saved)
      remember(state.history)
    },
    /** Take all of them back. Undo brings them back again. */
    removeAll() {
      clear()
      commit(original)
    },
    choose,
    ready,
    open,
    place,
    undo,
    key,
    move,
    duplicate,
    remove,
    change,
    select,
    clear,
    startText,
    finishText,
    write,
    pick(id: number) {
      setTool(undefined)
      setStamp(undefined)
      select(id)
    },
    markSaved() {
      setSaved(latest.current)
      clear()
    },
    payload() {
      return latest.current.filter((v) => !blank(v)).map((v) => v.mark)
    },
  }
}

type Draft = ReturnType<typeof useMarks>
/** The tools for filling in and signing, in the panel beside the page. */
export function MarkPanel({ draft, close }: { draft: Draft; close: () => void }) {
  const m = draft.current
  const kind = m?.mark.kind
  return (
    <section className="sizePanel" aria-label="Fill and sign">
      <PanelHead title="Fill & Sign" label="Finish filling in" close={close} />
      <div className="toolGrid" role="group" aria-label="Fill and sign tools">
        {tools.map(([name, Icon]) => (
          <button
            key={name}
            aria-pressed={draft.tool === name}
            title={name === 'Signature' ? 'Add visible signature' : name}
            onClick={() => draft.choose(name)}
          >
            <Icon />
            {name}
          </button>
        ))}
        <button
          aria-label="Undo mark"
          title={hint('Undo', mod + ' Z')}
          disabled={!draft.canUndo}
          onClick={draft.undo}
        >
          <Undo2 />
          Undo
        </button>
      </div>
      {draft.error ? (
        <p role="alert">{draft.error}</p>
      ) : (
        <p className="kitHint" role="status">
          {m
            ? 'Drag to move it. Arrow keys move it a little at a time.'
            : draft.tool
              ? 'Click the page to ' +
                (draft.tool === 'Text'
                  ? 'start typing'
                  : 'place ' +
                    (draft.tool === 'Initials' ? 'your ' : 'a ') +
                    draft.tool.toLowerCase()) +
                '.'
              : 'Choose a tool, or select a mark to change it.'}
        </p>
      )}
      {m && (
        <section className="markActions">
          <h3>
            {kind === 'image' || kind === 'ink' ? 'Signature' : kind} on page {m.mark.page}
          </h3>
          {kind === 'text' && (
            <button className="toolRow" onClick={() => draft.startText(m)}>
              <PenLine />
              Edit text
            </button>
          )}
          <button className="toolRow" onClick={() => draft.move(0, 0, 1.14)}>
            <Plus />
            Make larger
          </button>
          <button className="toolRow" onClick={() => draft.move(0, 0, 0.88)}>
            <Minus />
            Make smaller
          </button>
          {(kind === 'image' || kind === 'ink' || kind === 'stamp') && (
            <button className="toolRow" onClick={draft.again}>
              {kind === 'stamp' ? <StampIcon /> : <Signature />}
              Place again
            </button>
          )}
          <button className="toolRow" onClick={draft.duplicate}>
            <Copy />
            Duplicate
          </button>
          <button className="toolRow" onClick={draft.remove}>
            <Trash2 />
            Delete
          </button>
        </section>
      )}
    </section>
  )
}

function Artwork({ m }: { m: PageMark }) {
  if (m.kind === 'image')
    return <img draggable={false} src={'data:image/png;base64,' + m.png} alt="Signature artwork" />
  if (m.kind === 'text')
    return (
      <svg viewBox={'0 0 ' + m.width + ' ' + m.height}>
        <text
          x="0"
          y={m.height * 0.8}
          fontSize={m.height / 1.2}
          fontFamily="FolioText, Arial, sans-serif"
          fill="currentColor"
          textLength={m.width}
          lengthAdjust="spacingAndGlyphs"
          style={{ whiteSpace: 'pre' }}
        >
          {m.text}
        </text>
      </svg>
    )
  if (m.kind === 'stamp') return <StampArt m={m} />
  if (m.kind === 'ink')
    return (
      <svg
        viewBox={'0 0 ' + m.width + ' ' + m.height}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={m.height * 0.022}
      >
        {m.strokes.map((line, i) => (
          <polyline
            key={i}
            points={line.map(([x, y]) => x * m.width + ',' + y * m.height).join(' ')}
          />
        ))}
      </svg>
    )
  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={11.5}
    >
      <path d={m.kind === 'tick' ? 'M10 52L38 82L91 13' : 'M14 14L86 86M14 86L86 14'} />
    </svg>
  )
}

function delta(dx: number, dy: number, turns: number) {
  for (let i = 0; i < turns; i++) [dx, dy] = [dy, -dx]
  return [dx, dy]
}

function Placed({
  entry,
  draft,
  turns,
  scale,
}: {
  entry: Entry
  draft: Draft
  turns: number
  scale: number
}) {
  const [preview, setPreview] = useState<Entry>()
  const drag = useRef<{ x: number; y: number; size: boolean; last?: Entry }>(undefined)
  const m = (preview ?? entry).mark
  const chosen = draft.current?.id === entry.id
  const rotation = (turns + 4 - m.turns) % 4
  const editing = draft.editing === entry.id
  const begin = (e: PointerEvent<HTMLDivElement>) => {
    if (!draft.active || e.button !== 0 || editing) return
    e.stopPropagation()
    draft.pick(entry.id)
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      size: (e.target as HTMLElement).classList.contains('resizeMark'),
    }
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || (!d.last && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 2)) return
    const [dx, dy] = delta((e.clientX - d.x) / scale, (e.clientY - d.y) / scale, rotation)
    const a = entry.mark
    d.last = d.size
      ? bound(entry, a.x, a.y, a.width + dx)
      : bound(entry, a.x + dx, a.y + dy, a.width)
    setPreview(d.last)
  }
  return (
    <div
      className="markPlane"
      style={{ width: entry.w, height: entry.h, transform: 'rotate(' + rotation * 90 + 'deg)' }}
    >
      <div
        className={'pageMark' + (chosen ? ' chosen' : '')}
        role="group"
        tabIndex={draft.active && !editing ? 0 : undefined}
        onFocus={(e) => {
          if (e.currentTarget === e.target) draft.pick(entry.id)
        }}
        aria-label={
          m.kind === 'text'
            ? m.text || 'Text'
            : m.kind === 'ink' || m.kind === 'image'
              ? 'Visible signature'
              : m.kind === 'stamp'
                ? 'Stamp ' + m.text
                : m.kind
        }
        style={{ left: m.x, top: m.y, width: m.width, height: m.height }}
        onPointerDown={begin}
        onPointerMove={move}
        onLostPointerCapture={() => {
          const next = drag.current?.last
          drag.current = undefined
          if (next) draft.change(next)
          setPreview(undefined)
        }}
        onDoubleClick={() => draft.startText(entry)}
      >
        {editing && m.kind === 'text' ? (
          <input
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label="Text on page"
            value={m.text}
            maxLength={512}
            placeholder="Type here"
            style={{
              fontSize: m.height / 1.2,
              width: Math.min(entry.w - m.x, Math.max(78, m.width + 4)),
            }}
            onChange={(e) => draft.write(entry, e.target.value)}
            onBlur={draft.finishText}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
            }}
          />
        ) : (
          <Artwork m={m} />
        )}
        {chosen && !editing && (
          <span
            className="resizeMark"
            title="Drag to resize"
            style={{ width: 12 / scale, height: 12 / scale }}
          />
        )}
      </div>
    </div>
  )
}

export function MarkLayer({
  draft,
  n,
  turns,
  size,
  width,
}: {
  draft: Draft
  n: number
  turns: number
  size: { width: number; height: number }
  width: number
}) {
  const w = turns % 2 ? size.height : size.width,
    h = turns % 2 ? size.width : size.height
  const scale = width / w
  return (
    <div
      className={'markLayer' + (draft.active ? ' working' : '') + (draft.tool ? ' placing' : '')}
      style={{ width: w, height: h, transform: 'scale(' + scale + ')' }}
      onClick={(e) => {
        if (e.target !== e.currentTarget || e.button !== 0) return
        const box = e.currentTarget.getBoundingClientRect()
        draft.place(n, turns, (e.clientX - box.left) / scale, (e.clientY - box.top) / scale, w, h)
      }}
    >
      {draft.items
        .filter((e) => e.mark.page === n)
        .map((e) => (
          <Placed key={e.id} entry={e} draft={draft} turns={turns} scale={scale} />
        ))}
    </div>
  )
}
