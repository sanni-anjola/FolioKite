import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { FileX2, Square, TextSelect, Undo2 } from 'lucide-react'
import type { Area, Output, Reader } from '@foliokite/client'
import { coordinates, selectedLines } from './Review'
import { doneText } from './Changes'
import { matches } from './Reading'
import { ToolPanel } from './ToolPanel'
import { findBoxes, offstage, type Box } from './words'

type Entry = Area & { id: number }
const nothing: Entry[] = []
const most = 20_000

export function useRedaction() {
  const [items, set] = useState(nothing)
  const [history, remember] = useState<Entry[][]>([])
  const [tool, choose] = useState<'text' | 'area'>('text')
  const [all, setAll] = useState(false)
  const [comments, keepComments] = useState(false)
  const [error, warn] = useState('')
  const serial = useRef(0)
  const latest = useRef(items)
  // From the moment a copy is being made, the boxes are the ones it is made of.
  const frozen = useRef(false)
  const replace = (next: Entry[]) => {
    latest.current = next
    set(next)
  }
  const room = (count: number) => {
    if (latest.current.length + count <= most) return true
    warn('That is too much for one copy. Mark less, or save this copy and go on from there.')
    return false
  }
  const commit = (next: Entry[]) => {
    if (frozen.current) return
    const previous = latest.current
    remember((old) => [...old.slice(-49), previous])
    replace(next)
    warn('')
  }
  return {
    items,
    tool,
    choose,
    all,
    setAll,
    /** Whether comments on pages without a box stay in the copy. */
    comments,
    keepComments,
    error,
    warn,
    canUndo: history.length > 0,
    add(page: number, boxes: Box[]) {
      if (!boxes.length) return
      if (!room(boxes.length)) return
      commit([...latest.current, ...boxes.map((box) => ({ ...box, page, id: ++serial.current }))])
    },
    addMany(found: Area[]) {
      if (frozen.current || !room(found.length)) return false
      commit([...latest.current, ...found.map((box) => ({ ...box, id: ++serial.current }))])
      return true
    },
    remove: (id: number) => commit(latest.current.filter((v) => v.id !== id)),
    clear: () => commit(nothing),
    undo() {
      const previous = history.at(-1)
      if (!previous || frozen.current) return
      remember(history.slice(0, -1))
      replace(previous)
    },
    freeze(on: boolean) {
      frozen.current = on
    },
    reset() {
      frozen.current = false
      replace(nothing)
      remember([])
      setAll(false)
      keepComments(false)
      warn('')
    },
    payload: (): Area[] =>
      latest.current.map(({ page, x, y, width, height }) => ({ page, x, y, width, height })),
  }
}
export type Redaction = ReturnType<typeof useRedaction>

const percent = ({ x, y, width, height }: Box) => ({
  left: x * 100 + '%',
  top: y * 100 + '%',
  width: width * 100 + '%',
  height: height * 100 + '%',
})

type Remark = { page: number; text: string; author?: string }
const comments = (n: number) => (n === 1 ? '1 comment' : n + ' comments')

/** The boxes on one page, and the pointer that draws them. */
export function RedactLayer({
  draft,
  n,
  turns,
  fixed,
}: {
  draft: Redaction
  n: number
  turns: number
  /** The copy is made. More boxes would not be in it, so this only shows them. */
  fixed: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const start = useRef<{ id: number; at: [number, number] }>(undefined)
  const [drawn, draw] = useState<Box>()
  const latest = useRef(draft)
  latest.current = draft
  const selecting = draft.tool === 'text'
  useEffect(() => {
    const el = ref.current!
    if (!selecting || fixed) return
    // Only a selection that starts on this page counts, wherever it ends.
    let dragging = false
    function begin(e: MouseEvent) {
      dragging = !!el.closest('.sheet')?.contains(e.target as Node)
    }
    function finish() {
      if (!dragging) return
      dragging = false
      const selection = window.getSelection()
      const layer = el.parentElement?.querySelector('.textLayer')
      if (!layer || !selection?.rangeCount || selection.isCollapsed) return
      if (!layer.contains(selection.anchorNode)) return
      if (!layer.contains(selection.focusNode)) {
        latest.current.warn('Select text on one page at a time.')
        return
      }
      const { width, height } = el.getBoundingClientRect()
      const [w, h] = turns % 2 ? [height, width] : [width, height]
      const lines = selectedLines(
        layer,
        selection.getRangeAt(0),
        coordinates(el, { width: w, height: h }, turns),
      )
      latest.current.add(
        n,
        lines.map(([x, y, wide, high]) => {
          // Cover the tails of letters too.
          const pad = 0.14 * Math.min(wide, high)
          const left = Math.max(0, x - pad)
          const top = Math.max(0, y - pad)
          return {
            x: left / w,
            y: top / h,
            width: (Math.min(w, x + wide + pad) - left) / w,
            height: (Math.min(h, y + high + pad) - top) / h,
          }
        }),
      )
      selection.removeAllRanges()
    }
    document.addEventListener('mousedown', begin, true)
    document.addEventListener('mouseup', finish)
    return () => {
      document.removeEventListener('mousedown', begin, true)
      document.removeEventListener('mouseup', finish)
    }
  }, [selecting, fixed, n, turns])
  const point = (e: PointerEvent) =>
    coordinates(ref.current!, { width: 1, height: 1 }, turns)(e.clientX, e.clientY)
  return (
    <div
      ref={ref}
      className={'redactLayer' + (selecting || fixed ? '' : ' drawing')}
      onPointerDown={(e) => {
        if (selecting || fixed || e.button !== 0 || e.target !== e.currentTarget) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = { id: e.pointerId, at: point(e) }
      }}
      onPointerMove={(e) => {
        if (start.current?.id !== e.pointerId) return
        const [a, b] = start.current.at
        const [x, y] = point(e)
        draw({
          x: Math.min(a, x),
          y: Math.min(b, y),
          width: Math.abs(a - x),
          height: Math.abs(b - y),
        })
      }}
      onLostPointerCapture={() => {
        start.current = undefined
        if (drawn && drawn.width > 0.003 && drawn.height > 0.003) draft.add(n, [drawn])
        draw(undefined)
      }}
    >
      {draft.items
        .filter((v) => v.page === n)
        .map((v) =>
          fixed ? (
            <span key={v.id} className="blackBox" style={percent(v)} />
          ) : (
            <button
              key={v.id}
              className="blackBox"
              style={percent(v)}
              aria-label={'Remove box on page ' + n}
              title="Click to remove this box"
              onClick={() => draft.remove(v.id)}
            />
          ),
        )}
      {drawn && <span className="blackBox" style={percent(drawn)} />}
    </div>
  )
}

export function RedactPanel({
  draft,
  reader,
  page,
  pages,
  go,
  apply,
  remarks,
  others,
  ...panel
}: {
  draft: Redaction
  /** Every comment in the file. */
  remarks: Remark[]
  /** Those on pages without a box. */
  others: Remark[]
  reader: Reader
  page: number
  pages: number
  go: (page: number) => void
  apply: () => void
  output?: Output
  saved: boolean
  save: () => void
  next: () => void
  reset: () => void
  close: () => void
}) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState('')
  /** The words that people marked, to look for them in comments as well. */
  const [words, setWords] = useState<string[]>([])
  const [reading, setReading] = useState<number>()
  const search = useRef<AbortController>(undefined)
  useEffect(() => () => search.current?.abort(), [])
  const mentions = (list: Remark[], words: string[]) =>
    list.filter((c) =>
      words.some((w) => matches(c.text, w).length || matches(c.author ?? '', w).length),
    ).length
  const markAll = async () => {
    const words = query.trim()
    if (!words) return
    search.current?.abort()
    const control = new AbortController()
    search.current = control
    setFound('')
    const areas: Area[] = []
    let count = 0
    let silent = 0
    try {
      for (let n = 1; n <= pages; n++) {
        setReading(n)
        const hits = await offstage(reader, n, control.signal, (layer, frame) => {
          if (!layer.textContent?.trim()) silent++
          return findBoxes(layer, frame, words, 0.14)
        })
        count += hits.length
        for (const boxes of hits) for (const box of boxes) areas.push({ ...box, page: n })
        if (areas.length > most) break
      }
      if (control.signal.aborted) return
      if (areas.length && !draft.addMany(areas)) return
      setWords((old) => [...old.filter((w) => w !== words), words])
      const places = count === 1 ? '1 place' : count + ' places'
      const noted = mentions(remarks, [words])
      setFound(
        (count ? 'Marked ' + places + '.' : 'Not found.') +
          (silent
            ? ' ' +
              (silent === 1 ? '1 page has' : silent + ' pages have') +
              ' no searchable text, so look there yourself.'
            : '') +
          (noted ? ' Also in ' + comments(noted) + '.' : ''),
      )
    } catch {
      if (control.signal.aborted) return
      // What was found so far is marked, so that only the rest is left to do.
      if (areas.length) draft.addMany(areas)
      setFound('Couldn’t read every page. Mark the rest yourself.')
    } finally {
      if (search.current === control) {
        search.current = undefined
        setReading(undefined)
      }
    }
  }
  const byPage = new Map<number, number>()
  for (const { page } of draft.items) byPage.set(page, (byPage.get(page) ?? 0) + 1)
  const marked = [...byPage].sort(([a], [b]) => a - b)
  const told = draft.comments ? mentions(others, words) : 0
  const gone = remarks.length - (draft.comments ? others.length : 0)
  return (
    <ToolPanel
      title="Redact"
      done={doneText('redact')}
      {...panel}
      result={
        <>
          <p>
            <b>What was under the black boxes is gone.</b> FolioKite read the finished copy again to
            make sure.
          </p>
          {gone > 0 && <p>{comments(gone)} left out as well.</p>}
          {draft.comments && others.length > 0 && (
            <p>
              {comments(others.length)} on other pages stayed in the copy. Read them before you
              save.
            </p>
          )}
          <p>
            Look through the pages before you save. Anything still visible is still in the copy.
          </p>
          <p>Redacted pages are now pictures. To search them again, use OCR next.</p>
        </>
      }
    >
      <p>Cover what nobody may see. The copy won’t contain it any more.</p>
      <div className="mode scope" role="group" aria-label="How to mark">
        <button aria-pressed={draft.tool === 'text'} onClick={() => draft.choose('text')}>
          <TextSelect />
          Select text
        </button>
        <button aria-pressed={draft.tool === 'area'} onClick={() => draft.choose('area')}>
          <Square />
          Draw a box
        </button>
      </div>
      <form
        className="markAll"
        onSubmit={(e) => {
          e.preventDefault()
          void markAll()
        }}
      >
        <label htmlFor="redactFind">Mark a word everywhere</label>
        <div className="fields">
          <input
            id="redactFind"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="A name or number"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setFound('')
            }}
          />
          <button className="secondary" disabled={!query.trim() || reading !== undefined}>
            Mark
          </button>
        </div>
        <small role="status">
          {reading !== undefined
            ? 'Reading page ' + reading + ' of ' + pages + '…'
            : found ||
              'Other spellings, text in pictures and words that run on to the next page need a box by hand.'}
        </small>
      </form>
      <button
        className="secondary wide"
        onClick={() => draft.add(page, [{ x: 0, y: 0, width: 1, height: 1 }])}
      >
        <FileX2 />
        Cover all of page {page}
      </button>
      {draft.error && <p role="alert">{draft.error}</p>}
      {marked.length > 0 && (
        <div className="markedPages">
          <div className="row">
            <strong>
              {draft.items.length} {draft.items.length === 1 ? 'box' : 'boxes'} on {marked.length}{' '}
              {marked.length === 1 ? 'page' : 'pages'}
            </strong>
            <span>
              <button
                className="icon"
                aria-label="Undo box"
                title="Undo"
                disabled={!draft.canUndo}
                onClick={draft.undo}
              >
                <Undo2 />
              </button>
              <button className="toolBtn" onClick={draft.clear}>
                Clear
              </button>
            </span>
          </div>
          <div className="pageChips">
            {marked.slice(0, 200).map(([n, count]) => (
              <button
                key={n}
                aria-current={n === page ? 'page' : undefined}
                title={count + (count === 1 ? ' box' : ' boxes')}
                onClick={() => go(n)}
              >
                Page {n}
              </button>
            ))}
          </div>
        </div>
      )}
      {others.length > 0 && (
        <label className="check">
          <input
            type="checkbox"
            checked={draft.comments}
            onChange={(e) => draft.keepComments(e.target.checked)}
          />
          <span>
            Keep comments on other pages
            <small>
              There {others.length === 1 ? 'is 1' : 'are ' + others.length}. Without this, the
              highlights, notes and text boxes there are left out, too.
            </small>
          </span>
        </label>
      )}
      {told > 0 && (
        <p role="alert">{comments(told)} you keep would still show a word you marked.</p>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={draft.all}
          onChange={(e) => draft.setAll(e.target.checked)}
        />
        <span>
          Make every page a picture
          <small>For files that may hide text elsewhere. Makes the copy larger.</small>
        </span>
      </label>
      <button
        className="primary full"
        // Until the search is through, the copy would keep what it still finds.
        disabled={!draft.items.length || reading !== undefined}
        onClick={() => search.current || apply()}
      >
        Redact
      </button>
      <small className="hint">
        Pages with a box become pictures. Comments, contents, attachments, links inside the document
        and file details are left out of the copy.
      </small>
    </ToolPanel>
  )
}
