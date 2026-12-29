import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Bookmark as Ribbon,
  ChevronDown,
  ChevronUp,
  MessageSquareText,
  Search,
  TableOfContents,
  X,
} from 'lucide-react'
import type { Bookmark, OutlineItem, Reader } from '@foliokite/client'
import { reveal } from './reveal'
import { matches, type Match } from './Reading'
import { matchTools, type ToolGroup } from './ToolsPanel'
import './search.css'

const most = 10000
const step = 50
const few = 5
export type Remark = { id: string; page: number; label: string; text: string; author?: string }
type Heading = { title: string; page: number; dest?: unknown }

// The words around a match. Joining makes a string of its own. A slice would
// keep the text of the whole page in memory for every match.
function excerpt(text: string, start: number, end: number) {
  const tidy = (part: string) => part.replace(/\s+/g, ' ')
  const before = tidy(text.slice(Math.max(0, start - 36), start)).replace(
    /^\S*\s/,
    start > 36 ? '…' : '$&',
  )
  const hit = tidy(text.slice(start, Math.min(end, start + 80)))
  const after = tidy(text.slice(end, end + 60))
  return {
    line: [before, hit, after].join(''),
    from: before.length,
    to: before.length + hit.length,
  }
}

function Group({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section>
      <h3>
        {title}
        {count !== undefined && <span>{count.toLocaleString()}</span>}
      </h3>
      {children}
    </section>
  )
}

export function FindBar({
  input,
  reader,
  page,
  pages,
  select,
  close,
  ocr,
  narrow,
  remarks,
  openRemark,
  loadRemarks,
  bookmarks,
  visit,
  tools,
}: {
  input: RefObject<HTMLInputElement | null>
  reader: Reader
  page: number
  pages: number
  select: (m?: Match) => void
  close: () => void
  ocr?: () => void
  /** The card covers most of the page here, so it folds up after a choice. */
  narrow: boolean
  remarks: Remark[]
  openRemark: (id: string) => void
  loadRemarks: () => void
  bookmarks: Bookmark[]
  visit: (page: number, dest?: unknown) => void
  tools: ToolGroup[]
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<Match[]>([])
  const [current, setCurrent] = useState<Match>()
  const at = Math.max(0, hits.indexOf(current!))
  const [progress, setProgress] = useState('')
  const [scan, setScan] = useState(false)
  const [open, setOpen] = useState(true)
  const [headings, setHeadings] = useState<Heading[]>([])
  const selectRef = useRef(select)
  selectRef.current = select
  const pageRef = useRef(page)
  pageRef.current = page
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    const all: Heading[] = []
    const walk = (items: OutlineItem[]) => {
      for (const { title, destpageposfrom1: n, dest, kids } of items) {
        if (n) all.push({ title, page: n, dest })
        if (kids) walk(kids)
      }
    }
    reader.outline().then(
      (items) => {
        walk(items)
        if (live) setHeadings(all)
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [reader])
  useEffect(() => {
    input.current?.focus()
    const term = query.trim()
    setHits([])
    setCurrent(undefined)
    setScan(false)
    selectRef.current()
    setProgress(term ? 'Searching…' : '')
    if (!term) return
    setOpen(true)
    const c = new AbortController()
    const timer = setTimeout(async () => {
      loadRemarks()
      // Start where the reader is looking, then wrap round to page 1.
      const start = pageRef.current
      const before: Match[] = [],
        after: Match[] = []
      const total = () => before.length + after.length
      const show = () => setHits([...before, ...after])
      let anyText = false,
        skipped = 0,
        last = 0
      for (let i = 0; i < pages; i++) {
        const n = ((start - 1 + i) % pages) + 1
        if (c.signal.aborted) return
        try {
          const text = await reader.text(n, c.signal)
          if (c.signal.aborted) return
          if (text.trim()) anyText = true
          for (const [index, found] of matches(text, term).entries()) {
            const hit = { page: n, index, query: term, ...excerpt(text, found.start, found.end) }
            ;(n < start ? before : after).push(hit)
            if (total() === 1) {
              setCurrent(hit)
              selectRef.current(hit)
              show()
            }
            if (total() === most) break
          }
        } catch {
          if (c.signal.aborted) return
          skipped++
        }
        if (total() === most) break
        if (i === pages - 1 || performance.now() - last > 125) {
          setProgress(i + 1 + ' / ' + pages)
          show()
          last = performance.now()
        }
        if (i % 4 === 3) await new Promise((r) => setTimeout(r, 0))
      }
      if (c.signal.aborted) return
      show()
      setScan(!anyText && !skipped)
      setProgress(
        total() === most
          ? 'First 10,000'
          : skipped
            ? skipped + ' skipped'
            : total()
              ? ''
              : anyText
                ? 'No matches'
                : 'No text found',
      )
    }, 220)
    return () => {
      clearTimeout(timer)
      c.abort()
    }
  }, [reader, pages, query])
  useEffect(() => {
    reveal(list.current?.querySelector('[aria-current]'))
  }, [current])
  const fold = () => narrow && setOpen(false)
  function choose(hit: Match) {
    setCurrent(hit)
    select(hit)
  }
  function move(d: number) {
    if (!hits.length) return
    choose(hits[(at + d + hits.length) % hits.length])
    fold()
  }

  const term = query.trim().toLowerCase()
  const wide = term.length > 1
  const has = (...parts: (string | undefined)[]) =>
    wide && parts.some((part) => part?.toLowerCase().includes(term))
  const comments = remarks.filter((r) => has(r.text, r.author))
  const places = [
    ...bookmarks.map((b) => ({ ...b, dest: undefined, mine: true })),
    ...headings.map((h) => ({ ...h, mine: false })),
  ].filter((p) => has(p.title))
  const found = wide
    ? matchTools(tools, term).filter((tool) => !tool.why && tool.id !== 'find')
    : []
  const from = Math.floor(at / step) * step
  const any = hits.length || comments.length || places.length || found.length
  return (
    <div className="findCard" role="search">
      <div className="findBar">
        <Search />
        <input
          ref={input}
          type="text"
          maxLength={200}
          aria-label="Find in document"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Find words, comments or tools"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              move(e.shiftKey ? -1 : 1)
            }
          }}
        />
        <span role="status">
          {hits.length ? at + 1 + ' of ' + hits.length + ' ' : ''}
          {progress}
        </span>
        {scan && ocr && (
          <button className="toolBtn" onClick={ocr}>
            Run OCR
          </button>
        )}
        <button
          className="icon"
          aria-label="Previous match"
          title="Previous match"
          disabled={!hits.length}
          onClick={() => move(-1)}
        >
          <ArrowUp />
        </button>
        <button
          className="icon"
          aria-label="Next match"
          title="Next match"
          disabled={!hits.length}
          onClick={() => move(1)}
        >
          <ArrowDown />
        </button>
        {!!any && (
          <button
            className="icon"
            aria-label={open ? 'Hide results' : 'Show results'}
            title={open ? 'Hide results' : 'Show results'}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? <ChevronUp /> : <ChevronDown />}
          </button>
        )}
        <button className="icon" aria-label="Close search" title="Close search" onClick={close}>
          <X />
        </button>
      </div>
      {open && !!any && (
        <div
          className="findResults"
          role="region"
          aria-label="Search results"
          ref={list}
          tabIndex={0}
        >
          {!!hits.length && (
            <Group title="In this document" count={hits.length}>
              {from > 0 && (
                <button className="more" onClick={() => choose(hits[from - 1])}>
                  Earlier results
                </button>
              )}
              {hits.slice(from, from + step).map((hit) => (
                <button
                  key={hit.page + '-' + hit.index}
                  aria-current={hit === current || undefined}
                  onClick={() => {
                    choose(hit)
                    fold()
                  }}
                >
                  <span>
                    {hit.line?.slice(0, hit.from)}
                    <mark>{hit.line?.slice(hit.from, hit.to)}</mark>
                    {hit.line?.slice(hit.to)}
                  </span>
                  <small>Page {hit.page}</small>
                </button>
              ))}
              {hits.length > from + step && (
                <button className="more" onClick={() => choose(hits[from + step])}>
                  More results
                </button>
              )}
            </Group>
          )}
          {!!comments.length && (
            <Group title="Comments" count={comments.length}>
              {comments.slice(0, step).map((r) => (
                <button
                  key={r.id}
                  onClick={() => {
                    openRemark(r.id)
                    fold()
                  }}
                >
                  <MessageSquareText />
                  <span>{r.text || r.label}</span>
                  <small>Page {r.page}</small>
                </button>
              ))}
            </Group>
          )}
          {!!places.length && (
            <Group title="Bookmarks and contents" count={places.length}>
              {places.slice(0, step).map((p, i) => (
                <button
                  key={i}
                  onClick={() => {
                    visit(p.page, p.dest)
                    fold()
                  }}
                >
                  {p.mine ? <Ribbon /> : <TableOfContents />}
                  <span>{p.title}</span>
                  <small>Page {p.page}</small>
                </button>
              ))}
            </Group>
          )}
          {!!found.length && (
            <Group title="Tools">
              {found.slice(0, few).map(({ id, name, icon: Icon, run }) => (
                <button
                  key={id}
                  onClick={() => {
                    close()
                    run()
                  }}
                >
                  <Icon />
                  <span>{name}</span>
                </button>
              ))}
            </Group>
          )}
        </div>
      )}
    </div>
  )
}
