import { useEffect, useRef, useState } from 'react'
import { TableOfContents, X, Printer } from 'lucide-react'
import type { Client, Reader, OutlineItem } from '@foliokite/client'
import { reveal } from './reveal'
import { ranges } from './pages'

export type Match = {
  page: number
  index: number
  query: string
  /** The match with some words around it, and where it is in that line. */
  line?: string
  from?: number
  to?: number
}
/** Finds the words of a query, also where a hyphen splits one at the end of a line. */
function pattern(query: string) {
  const letters = [...query.replace(/\s+/g, ' ')]
  const inWord = (letter = '') => /[\p{L}\p{M}\p{N}]/u.test(letter)
  const parts = letters.map((letter, i) => {
    const next = letters[i + 1]
    if (letter === ' ') return '\\s+'
    // The line can also end after a hyphen that belongs to the word.
    if (/[-\u2010\u2011]/.test(letter)) return '[-\\u2010\\u2011]' + (inWord(next) ? '\\s*' : '')
    const plain = letter.replace(/[.*+?^${}()|[\]\\]/, '\\$&')
    return inWord(letter) && inWord(next) ? plain + '(?:\\u00ad\\s*|[-\\u2010\\u2011]\\s+)?' : plain
  })
  return new RegExp(parts.join(''), 'giu')
}
export function matches(text: string, query: string) {
  const positions: { start: number; end: number }[] = []
  for (const match of text.matchAll(pattern(query))) {
    positions.push({ start: match.index, end: match.index + match[0].length })
    if (positions.length === 10000) break
  }
  return positions
}

// A match can extend over several PDF text runs. Keep the positioned text
// nodes intact so that users can still select and copy it.
export function markText(root: HTMLElement, query: string, index: number) {
  const spans: HTMLElement[] = []
  const runs: string[] = []
  // A line break counts as one space, as in Reader.text().
  for (const el of root.querySelectorAll<HTMLElement>('.textLayer span, .textLayer br')) {
    if (el.localName === 'br') {
      if (runs.length) runs[runs.length - 1] += ' '
    } else if (el.textContent) {
      spans.push(el)
      runs.push(el.textContent)
    }
  }
  const hits = query ? matches(runs.join(''), query) : []
  let offset = 0,
    i = 0
  let active: HTMLElement | undefined
  spans.forEach((s, j) => {
    const text = s.textContent!
    const end = offset + text.length
    while (i < hits.length && hits[i].end <= offset) i++
    if (s.firstElementChild) s.textContent = text
    let from = 0
    for (let k = i; k < hits.length && hits[k].start < end; k++) {
      const start = Math.max(hits[k].start - offset, 0)
      const stop = Math.min(hits[k].end - offset, text.length)
      if (from === 0) s.replaceChildren()
      const mark = document.createElement('mark')
      mark.textContent = text.slice(start, stop)
      if (k === index) {
        mark.className = 'currentHit'
        active ??= mark
      }
      s.append(text.slice(from, start), mark)
      from = stop
    }
    if (from) s.append(text.slice(from))
    offset += runs[j].length
  })
  if (active) requestAnimationFrame(() => reveal(active))
}

export function Outline({
  reader,
  go,
}: {
  reader: Reader
  go: (n: number, dest?: unknown) => void
}) {
  const [entries, setEntries] = useState<OutlineItem[]>([])
  const [message, setMessage] = useState('Loading contents…')
  useEffect(() => {
    let live = true
    reader.outline().then(
      (list) => {
        if (live) {
          setEntries(list)
          setMessage(list.length ? '' : 'This PDF brings no table of contents.')
        }
      },
      () => {
        if (live) setMessage('Contents unavailable.')
      },
    )
    return () => {
      live = false
    }
  }, [reader])
  function branch(items: OutlineItem[], depth = 0): React.ReactNode {
    return items.map(({ title, kids, dest, destpageposfrom1: n }, i) => (
      <div key={i}>
        <button
          disabled={!n}
          title={title}
          style={{ paddingLeft: 12 + Math.min(depth, 6) * 10 }}
          onClick={() => n && go(n, dest)}
        >
          <span>{title || 'Untitled'}</span>
          <small>{n}</small>
        </button>
        {!!kids?.length && branch(kids, depth + 1)}
      </div>
    ))
  }
  return (
    <div className="outlineList">
      {message ? (
        <p>
          <TableOfContents />
          {message}
        </p>
      ) : (
        branch(entries)
      )}
    </div>
  )
}

export function PrintDialog({
  allowHideAnnotations,
  client,
  reader,
  id,
  page,
  pages,
  turn,
  close,
}: {
  client: Client
  reader: Reader
  id: number
  page: number
  pages: number
  allowHideAnnotations?: boolean
  turn: (page: number) => number
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const sheets = useRef<HTMLDivElement>(null)
  const [choice, setChoice] = useState(pages <= 20 ? 'All pages' : 'Current page')
  const [input, setInput] = useState('')
  const [annotations, setAnnotations] = useState(true)
  const [fit, setFit] = useState(true)
  const [orientation, setOrientation] = useState('portrait')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => {
      active.current?.abort()
      el.close()
    }
  }, [])
  const print = async () => {
    const controller = new AbortController()
    const signal = controller.signal
    active.current = controller
    const root = sheets.current!
    root.replaceChildren()
    setError('')
    try {
      const limit = 'Choose a range of up to 40 pages per print job.'
      if (choice === 'All pages' && pages > 40) throw Error(limit)
      const list =
        choice === 'Range'
          ? ranges(input, pages, 40)
              .flat()
              .map((i) => i + 1)
          : choice === 'All pages'
            ? Array.from({ length: pages }, (_, i) => i + 1)
            : [page]
      let pixels = 0
      for (const n of list) {
        setStatus('Preparing page ' + n + '…')
        const canvas = document.createElement('canvas')
        const box = await reader.printPage(n, turn(n), canvas, signal, annotations)
        signal.throwIfAborted()
        pixels += canvas.width * canvas.height
        if (pixels > 80_000_000)
          throw Error('These pages need more print memory. Choose a smaller range.')
        canvas.style.width = box.width + 'pt'
        canvas.style.height = box.height + 'pt'
        const wrapper = document.createElement('div')
        wrapper.append(canvas)
        root.append(wrapper)
      }
      setStatus('Close this panel after printing.')
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      signal.throwIfAborted()
      await client.print!(id)
    } catch (e) {
      if (signal.aborted) return
      root.replaceChildren()
      setStatus('')
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  return (
    <>
      <dialog ref={dialog} className="readerPrint" aria-label="Print PDF" onCancel={close}>
        <div className="row">
          <h2>Print PDF</h2>
          <button aria-label="Close print" className="icon" onClick={close}>
            <X />
          </button>
        </div>
        {status ? (
          <p role="status">{status}</p>
        ) : (
          <>
            <label>
              Pages
              <select value={choice} onChange={(e) => setChoice(e.target.value)}>
                <option>Current page</option>
                <option>All pages</option>
                <option>Range</option>
              </select>
            </label>
            {choice === 'Range' && (
              <input
                aria-label="Print range"
                placeholder="1–3, 5"
                value={input}
                onChange={(e) => setInput(e.target.value)}
              />
            )}
            <label>
              Paper orientation
              <select value={orientation} onChange={(e) => setOrientation(e.target.value)}>
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
            </label>
            <label>
              Scale
              <select
                value={fit ? 'fit' : 'actual'}
                onChange={(e) => setFit(e.target.value === 'fit')}
              >
                <option value="fit">Fit to paper</option>
                <option value="actual">Actual size</option>
              </select>
            </label>
            {allowHideAnnotations && (
              <label>
                Include annotation artwork
                <input
                  style={{ width: 'auto' }}
                  type="checkbox"
                  checked={annotations}
                  onChange={(e) => setAnnotations(e.target.checked)}
                />
              </label>
            )}
            <small>
              Print up to 40 pages at a time. Check margins and scale in the system dialog.
            </small>
            {error && <p role="alert">{error}</p>}
            <button className="primary" onClick={print}>
              <Printer />
              Continue to print
            </button>
          </>
        )}
      </dialog>
      <style>{'@media print { @page { size: ' + orientation + '; margin: 0; } }'}</style>
      <div aria-hidden className={'printSheets ' + (fit ? 'fit' : '')} ref={sheets} />
    </>
  )
}
