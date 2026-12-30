import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from 'react'
import {
  Highlighter,
  Underline,
  Strikethrough,
  SquareDashed,
  StickyNote,
  Pencil,
  Undo2,
  ChevronDown,
  ChevronUp,
  Trash2,
  MessageSquareText,
} from 'lucide-react'
import type {
  Client,
  PageSize,
  Line,
  MarkupStyle,
  PdfComment,
  Point,
  ReviewEdit,
  RGB,
} from '@foliokite/client'
import './review.css'
import { past, type Past } from './past'
import { reveal } from './reveal'
import { hint, mod } from './keys'
import { PanelHead } from './ToolsPanel'

const tools = [
  ['highlight', 'Highlight', Highlighter, 'Select text to highlight it. For scans, use Area.', 'H'],
  ['underline', 'Underline', Underline, 'Select text to underline it.', 'U'],
  ['strike', 'Strike-through', Strikethrough, 'Select text to strike it through.', ''],
  ['area', 'Area', SquareDashed, 'Drag a highlight over any part of the page.', ''],
  ['note', 'Note', StickyNote, 'Click anywhere to leave a sticky note.', 'N'],
  ['ink', 'Draw', Pencil, 'Drag to draw. Each stroke can have a comment.', 'D'],
] as const
type Tool = (typeof tools)[number][0]
const colors: Record<string, RGB> = {
  Gold: [255, 190, 20],
  Mint: [15, 181, 125],
  Blue: [28, 118, 238],
  Rose: [236, 62, 99],
}
const rgb = (color: RGB) => 'rgb(' + color.join(',') + ')'
const label = (style: Tool) => tools.find(([id]) => id === style)![1]
type Entry = { id: string; edit: ReviewEdit }
type Row = {
  rect?: number[] | null
  id: string
  page: number
  label: string
  text: string
  author?: string
  editable: boolean
  entry: Entry
  existing: boolean
}
const original: Entry[] = []
const units = (edit: ReviewEdit) =>
  edit.kind === 'ink' ? edit.points.length : edit.kind === 'markup' ? edit.lines.length * 4 : 1

/** Everything about the drafts that undoing a later step has to bring back. */
export type ReviewState = {
  items: Entry[]
  saved: Entry[]
  history: Past<Entry[]>[]
  flatten: boolean
  savedFlat: boolean
}
const nothing: ReviewState = {
  items: original,
  saved: original,
  history: [],
  flatten: false,
  savedFlat: false,
}

export function useReview(
  client: Client,
  id: number,
  /** The version of the file that comments are read from. */
  version: number,
  go: (page: number) => void,
) {
  const [active, enable] = useState(false)
  const [tool, choose] = useState<Tool>('highlight')
  const [color, tint] = useState('Gold')
  const [selected, select] = useState('')
  const [dialog, open] = useState<Entry>()
  const [items, set] = useState(original)
  const [saved, remember] = useState(original)
  const [flatten, setFlatten] = useState(false)
  const [savedFlat, saveFlat] = useState(false)
  const [history, push] = useState<Past<Entry[]>[]>([])
  const [error, warn] = useState('')
  const [loading, status] = useState('')
  const [existing, found] = useState<PdfComment[]>([])
  const serial = useRef(0)
  const started = useRef<number>(undefined)
  const load = () => {
    if (started.current === version || !client.comments) return
    started.current = version
    status('Looking for comments…')
    void client.comments(id).then(
      (list) => {
        if (started.current !== version) return
        found(list)
        status('')
      },
      () => {
        if (started.current !== version) return
        started.current = undefined
        status('Couldn’t load existing comments.')
      },
    )
  }
  // A tool can move comments, or make new ones part of the file.
  useEffect(() => {
    if (started.current !== undefined) load()
  }, [version])
  const rows = useMemo(() => {
    const changes = new Map(items.map((item) => [item.id, item]))
    const result: Row[] = existing.map((c) => {
      const id = 'old-' + c.page + '-' + c.index
      const entry: Entry = changes.get(id) ?? {
        id,
        edit: { kind: 'update', page: c.page, index: c.index, text: c.text },
      }
      return { ...c, id, text: entry.edit.text, entry, existing: true }
    })
    for (const entry of items) {
      const { edit, id } = entry
      if (edit.kind === 'update') continue
      result.push({
        id,
        page: edit.page,
        text: edit.text,
        label: edit.kind === 'markup' ? label(edit.style) : edit.kind === 'note' ? 'Note' : 'Ink',
        editable: true,
        entry,
        existing: false,
      })
    }
    return result.sort((a, b) => a.page - b.page)
  }, [existing, items])
  const byPage = useMemo(() => {
    const map = new Map<number, Entry[]>()
    for (const entry of items) {
      const e = entry.edit
      if (e.kind === 'update') continue
      const list = map.get(e.page) ?? []
      list.push(entry)
      map.set(e.page, list)
    }
    return map
  }, [items])
  const canFlatten = items.length > 0 && items.every((e) => !e.edit.text)
  const commit = (next: Entry[], key: string) => {
    if (next.length > 2000 || next.reduce((sum, e) => sum + units(e.edit), 0) > 200000) {
      warn('Save and reopen this copy before adding more annotations.')
      return
    }
    if (next.some((e) => e.edit.text)) setFlatten(false)
    const before = past(items)
    push((h) => [...h.slice(-49), before])
    set(next.length ? next : original)
    select(key)
    warn('')
    open(undefined)
  }
  const put = (entry: Entry) =>
    commit(
      items.some((i) => i.id === entry.id)
        ? items.map((i) => (i.id === entry.id ? entry : i))
        : [...items, entry],
      entry.id,
    )
  const add = (edit: ReviewEdit) => {
    const entry = { id: 'draft-' + ++serial.current, edit }
    if (edit.kind === 'note') open(entry)
    else put(entry)
  }
  const focus = (row: Row) => {
    select(row.id)
    go(row.page)
  }
  const undo = () => {
    const prev = history.at(-1)?.was
    if (!prev) return
    const change = items.find((e, i) => e !== prev[i]) ?? prev.at(-1)
    set(prev)
    push(history.slice(0, -1))
    warn('')
    select(prev.at(-1)?.id ?? '')
    if (change) go(change.edit.page)
  }
  const markSaved = () => {
    remember(items)
    saveFlat(canFlatten && flatten)
  }
  const restore = (state: ReviewState = nothing) => {
    set(state.items)
    remember(state.saved)
    push(state.history)
    setFlatten(state.flatten)
    saveFlat(state.savedFlat)
    select('')
    warn('')
  }
  return {
    active,
    load,
    start: () => {
      enable(true)
      load()
    },
    state: (): ReviewState => ({ items, saved, history, flatten, savedFlat }),
    restore,
    /** Take all of them back. Undo brings them back again. */
    clear: () => commit(original, ''),
    done: () => {
      enable(false)
      select('')
      warn('')
    },
    tool,
    choose: (t: Tool) => {
      choose(t)
      warn('')
    },
    color: colors[color],
    tint,
    items,
    byPage,
    rows,
    current: rows.find((r) => r.id === selected),
    selected,
    focus,
    dialog,
    open,
    add,
    put,
    remove: (id: string) =>
      commit(
        items.filter((e) => e.id !== id),
        '',
      ),
    undo,
    /** When the change was made that undo takes back. */
    changedAt: history.at(-1)?.at,
    loading,
    error,
    warn,
    has: !!items.length,
    dirty: items !== saved || (items.length > 0 && savedFlat !== (canFlatten && flatten)),
    markSaved,
    flatten: canFlatten && flatten,
    canFlatten,
    setFlatten,
    payload: () => ({ edits: items.map((e) => e.edit), flatten: canFlatten && flatten }),
  }
}
type Draft = ReturnType<typeof useReview>
export function CommentDialog({ draft, entry }: { draft: Draft; entry: Entry }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [text, set] = useState(entry.edit.text)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  const required = entry.edit.kind === 'note' || entry.edit.kind === 'update'
  const submit = () => {
    if (!required || text.trim())
      draft.put({ ...entry, edit: { ...entry.edit, text: text.trim() } })
  }
  return (
    <dialog
      ref={ref}
      className="commentDialog"
      aria-label="Comment"
      onCancel={() => draft.open(undefined)}
    >
      <section>
        <h2>
          {entry.edit.text ? 'Edit comment' : 'Add comment'} · Page {entry.edit.page}
        </h2>
        <textarea
          autoFocus
          aria-label="Comment text"
          maxLength={2000}
          placeholder="Write a comment…"
          value={text}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {draft.error && <p role="alert">{draft.error}</p>}
        <div className="row">
          <button className="toolBtn" onClick={() => draft.open(undefined)}>
            Cancel
          </button>
          <button className="primary" disabled={required && !text.trim()} onClick={submit}>
            Apply comment
          </button>
        </div>
      </section>
    </dialog>
  )
}

/** The tools for marking up, in the panel beside the page. */
function ReviewKit({ draft: d, undo }: { draft: Draft; undo?: () => void }) {
  return (
    <>
      <div className="toolGrid" role="group" aria-label="Review tools">
        {tools.map(([tool, name, Icon, , key]) => (
          <button
            key={tool}
            aria-label={name}
            aria-pressed={d.tool === tool}
            title={key ? hint(name, key) : name}
            onClick={() => d.choose(tool)}
          >
            <Icon />
            {tool === 'strike' ? 'Strike' : name}
          </button>
        ))}
      </div>
      <div className="kitRow">
        <div className="swatches" role="group" aria-label="Color">
          {Object.entries(colors).map(([name, value]) => (
            <button
              className="swatch"
              key={name}
              title={name}
              aria-label={name}
              aria-pressed={d.color === value}
              onClick={() => d.tint(name)}
            >
              <i style={{ background: rgb(value) }} />
            </button>
          ))}
        </div>
        <button
          className="toolBtn"
          aria-label="Undo last change"
          title={hint('Undo', mod + ' Z')}
          disabled={!undo}
          onClick={undo}
        >
          <Undo2 />
          Undo
        </button>
      </div>
      <p className="kitHint" role="status">
        {d.error || tools.find(([id]) => id === d.tool)![3]}
      </p>
      {d.canFlatten && (
        <label
          className="check"
          title="Make new marks permanent in the saved copy. Existing comments stay editable."
        >
          <input
            type="checkbox"
            checked={d.flatten}
            onChange={(e) => d.setFlatten(e.target.checked)}
          />
          Flatten new marks
        </label>
      )}
    </>
  )
}

/** Every comment in the document and, in Comment mode, the tools to add more. */
export function CommentPanel({
  draft: d,
  editable,
  undo,
  close,
}: {
  draft: Draft
  editable: boolean
  /** Takes back the last change, which can be from another tool. */
  undo?: () => void
  close: () => void
}) {
  const index = d.rows.findIndex((r) => r.id === d.selected)
  const group = Math.floor(Math.max(index, 0) / 40) * 40
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    reveal(list.current?.querySelector('[aria-current=true]'))
  }, [index])
  const move = (delta: number) => {
    const row = d.rows[index + delta]
    if (row) d.focus(row)
  }
  return (
    <section className="sizePanel comments" aria-label="Comments">
      <PanelHead
        title={d.active ? 'Comment' : 'Comments'}
        label={d.active ? 'Finish commenting' : 'Hide comments'}
        close={close}
      />
      {d.active && <ReviewKit draft={d} undo={undo} />}
      <div className="commentsHead">
        <h3>In this document</h3>
        <span>
          {index >= 0 ? index + 1 + ' / ' : ''}
          {d.rows.length}
        </span>
        <button
          className="icon"
          title="Previous comment"
          aria-label="Previous comment"
          disabled={index <= 0}
          onClick={() => move(-1)}
        >
          <ChevronUp />
        </button>
        <button
          className="icon"
          title="Next comment"
          aria-label="Next comment"
          disabled={index + 1 >= d.rows.length}
          onClick={() => move(1)}
        >
          <ChevronDown />
        </button>
      </div>
      <div
        className="commentList"
        role="group"
        aria-label="Comments in this document"
        ref={list}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            move(e.key === 'ArrowDown' ? 1 : -1)
          }
        }}
      >
        {d.loading && <p role="status">{d.loading}</p>}
        {!d.rows.length && !d.loading && (
          <div className="emptyComments">
            <MessageSquareText />
            <strong>No comments yet</strong>
            <p>{d.active ? 'Highlight text, draw or add a note.' : 'Choose Comment to add one.'}</p>
          </div>
        )}
        {group > 0 && (
          <button className="toolBtn" onClick={() => d.focus(d.rows[group - 1])}>
            Earlier comments
          </button>
        )}
        {d.rows.slice(group, group + 40).map((row) => {
          const e = row.entry.edit
          return (
            <article key={row.id} aria-current={row.id === d.selected}>
              <button className="commentTarget" onClick={() => d.focus(row)}>
                <strong>
                  {'color' in e && <i style={{ background: rgb(e.color) }} />}
                  {row.label} <small>Page {row.page}</small>
                </strong>
                {row.author && <small>{row.author}</small>}
                {row.text && <span>{row.text}</span>}
              </button>
              {editable && row.editable && (
                <div>
                  <button className="toolBtn" onClick={() => d.open(row.entry)}>
                    {row.text ? 'Edit comment' : 'Add comment'}
                  </button>
                  {!row.existing && (
                    <button
                      className="icon"
                      aria-label="Delete annotation"
                      title="Delete annotation"
                      onClick={() => d.remove(row.id)}
                    >
                      <Trash2 />
                    </button>
                  )}
                </div>
              )}
            </article>
          )
        })}
        {group + 40 < d.rows.length && (
          <button className="toolBtn" onClick={() => d.focus(d.rows[group + 40])}>
            More comments
          </button>
        )}
      </div>
    </section>
  )
}

type Size = PageSize
export function coordinates(el: Element, size: { width: number; height: number }, turns: number) {
  const rect = el.getBoundingClientRect()
  return (x: number, y: number): Point => {
    let u = (x - rect.left) / rect.width,
      v = (y - rect.top) / rect.height
    for (let i = 0; i < turns; i++) [u, v] = [v, 1 - u]
    return [Math.max(0, Math.min(1, u)) * size.width, Math.max(0, Math.min(1, v)) * size.height]
  }
}
function box([x, y]: Point, [u, v]: Point, turn = 0): Line {
  return [Math.min(x, u), Math.min(y, v), Math.abs(u - x), Math.abs(v - y), turn]
}

// Measure only selected text nodes. A range across several spans can include
// whole ancestor boxes as well as glyphs, duplicating or bridging lines.
export function selectedLines(layer: Element, range: Range, point: ReturnType<typeof coordinates>) {
  const result: Line[] = []
  const rotation = Number(layer.getAttribute('data-main-rotation') || 0)
  const walk = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT)
  const root = walk.root
  for (
    let node: Node | null = root.nodeType === Node.TEXT_NODE ? root : walk.nextNode();
    node;
    node = walk.nextNode()
  ) {
    if (!range.intersectsNode(node) || !node.textContent?.trim()) continue
    const part = document.createRange()
    part.selectNodeContents(node)
    if (node === range.startContainer) part.setStart(node, range.startOffset)
    if (node === range.endContainer) part.setEnd(node, range.endOffset)
    const span = node.parentElement?.closest('span')
    const transform = span && getComputedStyle(span).transform
    const matrix = new DOMMatrix(transform && transform !== 'none' ? transform : undefined)
    const turn =
      (Math.round(rotation / 90 + (Math.atan2(matrix.b, matrix.a) * 2) / Math.PI) + 4) % 4
    for (const rect of part.getClientRects()) {
      const line = box(point(rect.left, rect.top), point(rect.right, rect.bottom), turn)
      if (line[2] > 0.1 && line[3] > 0.1) result.push(line)
      if (result.length > 4000) return []
    }
  }
  return result
}
function LineArt({ line, style }: { line: Line; style: MarkupStyle }) {
  const [x, y, w, h, t] = line
  if (style === 'highlight') return <rect x={x} y={y} width={w} height={h} />
  const f = style === 'strike' ? 0.52 : 0.93
  const u = x + w * (t === 1 ? 1 - f : f),
    v = y + h * (t === 2 ? 1 - f : f)
  return t % 2 ? <line x1={u} y1={y} x2={u} y2={y + h} /> : <line x1={x} y1={v} x2={x + w} y2={v} />
}
const Art = memo(function Art({
  entry,
  chosen,
  open,
}: {
  entry: Entry
  chosen: boolean
  open: Draft['open']
}) {
  const e = entry.edit
  if (e.kind === 'update') return null
  const highlight = e.kind === 'markup' && e.style === 'highlight'
  const color = rgb(e.color)
  return (
    <g
      className={'reviewArt ' + (chosen ? 'chosen' : '')}
      fill={highlight ? color : 'none'}
      stroke={highlight ? 'none' : color}
      strokeWidth={e.kind === 'ink' ? 2 : 1.35}
      opacity={highlight ? 0.48 : 1}
      onClick={() => {
        open(entry)
      }}
    >
      {e.text && <title>{e.text}</title>}
      {e.kind === 'markup' ? (
        e.lines.map((l, i) => <LineArt key={i} line={l} style={e.style} />)
      ) : e.kind === 'ink' ? (
        <polyline points={e.points.join(' ')} />
      ) : (
        <g transform={'translate(' + e.at.join(' ') + ')'} stroke="#242e33" strokeWidth="1">
          <rect x="1" y="1" width="16" height="16" fill={color} />
          <path d="M4 6H14 M4 9H14 M4 12H10" />
        </g>
      )}
    </g>
  )
})
export function ReviewLayer({
  draft: d,
  n,
  size,
  turns,
  width,
}: {
  draft: Draft
  n: number
  size: Size
  turns: number
  width: number
}) {
  const ref = useRef<SVGSVGElement>(null)
  const position = d.current?.page === n && d.current.rect ? size.project(d.current.rect) : null
  useEffect(() => {
    if (d.current?.page !== n) return
    const frame = requestAnimationFrame(() => reveal(ref.current?.querySelector('.chosen')))
    return () => cancelAnimationFrame(frame)
  }, [n, d.selected, d.current?.page])
  const gesture = useRef<{ id: number; points: Point[] } | undefined>(undefined)
  const trace = useRef<SVGPolylineElement>(null)
  const area = useRef<SVGRectElement>(null)
  const selecting = d.tool === 'highlight' || d.tool === 'underline' || d.tool === 'strike'
  const latest = useRef(d)
  latest.current = d
  useEffect(() => {
    const el = ref.current!
    if (!d.active || !selecting) return
    // Text that was selected before a tool was chosen stays unmarked. Only a
    // drag that starts on this page counts, wherever it ends.
    let dragging = false
    function begin(e: MouseEvent) {
      dragging = !!el.closest('.sheet')?.contains(e.target as Node)
    }
    function finish() {
      if (!dragging) return
      dragging = false
      const state = latest.current
      const selection = window.getSelection()
      const layer = el.parentElement?.querySelector('.textLayer')
      if (
        !layer ||
        !selection ||
        selection.isCollapsed ||
        !selection.rangeCount ||
        !layer.contains(selection.anchorNode)
      )
        return
      if (!layer.contains(selection.focusNode)) {
        state.warn('Select text on one page at a time.')
        return
      }
      const lines = selectedLines(layer, selection.getRangeAt(0), coordinates(el, size, turns))
      if (!lines.length) {
        state.warn('Try a shorter selection or use Area.')
        return
      }
      state.add({
        kind: 'markup',
        style: state.tool as MarkupStyle,
        lines,
        color: state.color,
        text: '',
        page: n,
      })
      selection.removeAllRanges()
    }
    document.addEventListener('mousedown', begin, true)
    document.addEventListener('mouseup', finish)
    return () => {
      document.removeEventListener('mousedown', begin, true)
      document.removeEventListener('mouseup', finish)
    }
  }, [d.active, selecting, size, n, turns])
  const point = (e: PointerEvent<SVGSVGElement>) =>
    coordinates(e.currentTarget, size, turns)(e.clientX, e.clientY)
  const clear = () => {
    gesture.current = undefined
    trace.current?.removeAttribute('points')
    area.current?.removeAttribute('width')
  }
  useEffect(clear, [d.tool, d.active, turns])
  function down(e: PointerEvent<SVGSVGElement>) {
    if (!d.active || selecting || e.button !== 0 || !e.isPrimary || e.target !== e.currentTarget)
      return
    e.preventDefault()
    const [x, y] = point(e)
    if (d.tool === 'note') {
      if (Math.min(size.width, size.height) < 18) {
        d.warn('This page is too small for a note.')
        return
      }
      d.add({
        kind: 'note',
        page: n,
        text: '',
        color: d.color,
        at: [Math.min(x, size.width - 18), Math.min(y, size.height - 18)],
      })
      return
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    gesture.current = { points: [[x, y]], id: e.pointerId }
  }
  function move(e: PointerEvent<SVGSVGElement>) {
    const g = gesture.current
    if (!g || e.pointerId !== g.id) return
    const p = point(e)
    if (d.tool === 'ink') {
      const [a, b] = g.points.at(-1)!
      if (Math.hypot(p[0] - a, p[1] - b) < 0.4 || g.points.length >= 10000) return
      g.points.push(p)
      const append = ([x, y]: Point) => {
        const pt = e.currentTarget.createSVGPoint()
        pt.x = x
        pt.y = y
        trace.current!.points.appendItem(pt)
      }
      if (g.points.length === 2) append(g.points[0])
      append(p)
    } else {
      const rect = box(g.points[0], p)
      for (const [i, key] of ['x', 'y', 'width', 'height'].entries())
        area.current!.setAttribute(key, String(rect[i]))
    }
  }
  function up(e: PointerEvent<SVGSVGElement>) {
    const g = gesture.current
    if (!g || e.pointerId !== g.id) return
    move(e)
    if (d.tool === 'ink') {
      if (g.points.length > 1)
        d.add({ kind: 'ink', page: n, color: d.color, text: '', points: g.points })
    } else {
      const line = box(g.points[0], point(e))
      if (line[2] > 1 && line[3] > 1)
        d.add({
          kind: 'markup',
          page: n,
          color: d.color,
          text: '',
          style: 'highlight',
          lines: [line],
        })
    }
    clear()
  }
  return (
    <svg
      ref={ref}
      className={'reviewLayer ' + (d.active ? (selecting ? 'selectText' : 'drawReview') : '')}
      width={width}
      height={(width * size.height) / size.width}
      viewBox={'0 0 ' + size.width + ' ' + size.height}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onLostPointerCapture={clear}
      onPointerCancel={clear}
    >
      {position && (
        <rect
          className="chosen"
          stroke="#19755f"
          fill="none"
          strokeDasharray="4 2"
          strokeWidth="1.5"
          pointerEvents="none"
          x={Math.min(position[0], position[2]) - 2}
          y={Math.min(position[1], position[3]) - 2}
          width={Math.abs(position[2] - position[0]) + 4}
          height={Math.abs(position[3] - position[1]) + 4}
        />
      )}
      {d.byPage.get(n)?.map((entry) => (
        <Art key={entry.id} entry={entry} chosen={d.selected === entry.id} open={d.open} />
      ))}
      <polyline
        ref={trace}
        stroke={rgb(d.color)}
        fill="none"
        strokeWidth={2}
        pointerEvents="none"
      />
      <rect ref={area} fill={rgb(d.color)} opacity=".48" pointerEvents="none" />
    </svg>
  )
}
