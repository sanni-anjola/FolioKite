import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  FilePlus2,
  Files,
  Image,
  Maximize2,
  RotateCw,
  Scissors,
  Trash2,
  Undo2,
  X,
  FileOutput,
} from 'lucide-react'
import {
  Reader,
  type Client,
  type DocumentInfo,
  type Layout,
  type PageRef,
  type Rotation,
  type Report,
} from '@foliokite/client'
import { reveal } from './reveal'
import { Sheet, useBox } from './Editor'
import { Kite } from './Landscape'
import { mac } from './keys'
import { ModeSwitch, ToolsButton, type Destination } from './Modes'
import { sequence, describe, ranges, relocate, repairNote } from './pages'
import './organizer.css'

export type OrganizerMode = 'all' | 'extract' | 'split' | 'images'
/** Where the page organizer starts from. */
export type Arranging = {
  plan: Rotation
  dirty: boolean
  page: number
  start?: OrganizerMode
  /** The version of the file with every change so far. */
  version?: number
  /** Make comments and marks editable again on the way back. */
  resume?: () => Promise<void>
}
interface Props {
  doc: DocumentInfo
  client: Client
  initial: Arranging
  blocked: boolean
  utilities: ReactNode
  /** Tells whether pages changed here that no file has yet. */
  back: (next: Destination | undefined, changed: boolean) => void
  home: () => void
  close: () => void
  alone: boolean
  onDirty: (dirty: boolean) => void
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  setBusy: Report
  notify: Report
  addDrop: RefObject<(() => void) | null>
}
const modes = [
  ['all', 'Combine', Files],
  ['extract', 'Extract', FileOutput],
  ['split', 'Split', Scissors],
  ['images', 'To images', Image],
] as const
const rowHeight = 237
const original: Layout = { paper: 'original', margin: 0 }
const nums = (n: number) => Array.from({ length: n }, (_, i) => i)
type Snapshot = { pages: PageRef[]; selection: number[] }

function Preview({
  doc,
  refPage,
  client,
  reader,
  close,
}: {
  doc: DocumentInfo
  refPage: PageRef
  client: Client
  reader?: Reader
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => dialog.current?.showModal(), [])
  const box = useBox()
  return (
    <dialog className="pagePreview" ref={dialog} onClose={close}>
      <div className="row">
        <strong>
          {doc.name} · Page {refPage.page}
        </strong>
        <button className="icon" aria-label="Close preview" onClick={close}>
          <X />
        </button>
      </div>
      <div className="bigPage" ref={box.ref}>
        {box.height > 0 && (
          <Sheet
            client={client}
            doc={doc}
            reader={reader}
            n={refPage.page}
            turns={refPage.turns}
            width={box.width}
            height={box.height}
          />
        )}
      </div>
    </dialog>
  )
}

export function Organizer({
  doc,
  client,
  initial,
  blocked,
  utilities,
  back: leave,
  home,
  close,
  alone,
  onDirty,
  job,
  setBusy,
  notify,
  addDrop,
}: Props) {
  const tools = client.organizer!
  const [files, setFiles] = useState(() => [
    { ...doc, id: initial.version ?? doc.id },
    ...(doc.extra ?? []),
  ])
  const fileMap = useMemo(() => new Map(files.map((f) => [f.id, f])), [files])
  const readers = useRef(new Map<number, Reader>())
  const readerFor = (file: DocumentInfo) => {
    if (!file.reader) return undefined
    let r = readers.current.get(file.id)
    if (!r) {
      r = new Reader(client, file)
      readers.current.set(file.id, r)
    }
    return r
  }
  useEffect(() => {
    const map = readers.current
    return () => {
      for (const r of map.values()) r.close()
      map.clear()
    }
  }, [client])
  const [start] = useState(() => sequence(files, initial.plan))
  const [pages, setPages] = useState(start)
  const [saved, setSaved] = useState<PageRef[] | undefined>(initial.dirty ? undefined : start)
  const [history, setHistory] = useState<Snapshot[]>([])
  const [selection, setSelection] = useState<number[]>([])
  const selected = useMemo(() => new Set(selection), [selection])
  const [mode, setMode] = useState<OrganizerMode>(initial.start ?? 'all')
  const [range, setRange] = useState('')
  const [byRange, setByRange] = useState(false)
  const [every, setEvery] = useState('1')
  const [format, setFormat] = useState<'png' | 'jpg'>('png')
  const [dpi, setDpi] = useState(300)
  const [quality, setQuality] = useState(95)
  const [layout, setLayout] = useState<Layout>(original)
  const [savedLayout, setSavedLayout] = useState(original)
  const [target, setTarget] = useState('')
  const [jump, setJump] = useState('')
  const [message, setMessage] = useState('')
  const exportNote = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (message) reveal(exportNote.current)
  }, [message])
  const [preview, setPreview] = useState<number>()
  const [offset, setOffset] = useState(0)
  const anchor = useRef(0)
  const box = useBox()
  const columns = Math.max(1, Math.floor((box.width - 24) / 166))
  const first = Math.max(0, Math.floor(offset / rowHeight) - 1) * columns
  const end = Math.min(pages.length, (Math.ceil((offset + box.height) / rowHeight) + 1) * columns)
  const images = files.some((f) => f.image)
  const scrollTo = (i: number) => {
    const el = box.ref.current
    if (!el) return
    const top = Math.floor(i / columns) * rowHeight
    if (top < el.scrollTop || top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top
  }
  const opened = useRef(false)
  useEffect(() => {
    if (box.width && !opened.current) {
      scrollTo(initial.page - 1)
      opened.current = true
    }
  }, [box.width])
  useEffect(() => {
    onDirty(saved !== pages || layout !== savedLayout)
  }, [pages, saved, layout, savedLayout, onDirty])
  const back = (next?: Destination) =>
    leave(next, (pages !== start && pages !== saved) || layout !== savedLayout)
  const choose = (indexes: number[]) => {
    setSelection(indexes)
    setRange(describe(indexes))
    setTarget('')
    setJump('')
  }
  const click = (index: number, shift: boolean) => {
    if (shift) {
      const a = Math.min(index, anchor.current)
      choose(nums(Math.abs(index - anchor.current) + 1).map((i) => a + i))
    } else {
      anchor.current = index
      choose(
        selected.has(index)
          ? selection.filter((i) => i !== index)
          : [...selection, index].sort((a, b) => a - b),
      )
    }
  }
  const edit = (next: PageRef[], indexes: number[] = []) => {
    if (!next.length) {
      notify('Keep at least one page.')
      return
    }
    setHistory((h) =>
      [
        ...h.slice(-Math.max(1, Math.min(39, Math.floor(1000000 / pages.length)))),
        { pages, selection },
      ].slice(-40),
    )
    setPages(next)
    choose(indexes)
    anchor.current = indexes[0] ?? 0
    setMessage('')
    if (indexes.length) requestAnimationFrame(() => scrollTo(indexes[0]))
  }
  const undo = () => {
    const prev = history.at(-1)
    if (!prev) return
    setHistory(history.slice(0, -1))
    setPages(prev.pages)
    choose(prev.selection)
    anchor.current = prev.selection[0] ?? 0
    setMessage('')
  }
  const move = (to: number, from = selection) => {
    if (!from.length) return
    const moved = relocate(pages, from, to)
    edit(moved.pages, moved.selection)
  }
  const duplicate = () => {
    const copies = Array.from(selected)
      .sort((a, b) => a - b)
      .map((i) => ({ ...pages[i] }))
    const after = selection[selection.length - 1] + 1
    edit(
      [...pages.slice(0, after), ...copies, ...pages.slice(after)],
      nums(copies.length).map((i) => after + i),
    )
  }
  const add = (source: 'picker' | 'drop') => {
    void job('Adding files', async () => {
      const added = await tools.add(doc.id, source, layout, setBusy)
      if (!added.length) return
      const extra = sequence(added)
      setFiles([...files, ...added])
      const text = repairNote(added)
      if (text) notify(text)
      edit(
        [...pages, ...extra],
        nums(extra.length).map((i) => pages.length + i),
      )
      setMode('all')
    })
  }
  useEffect(() => {
    addDrop.current = () => {
      if (!blocked && preview === undefined) add('drop')
    }
    return () => {
      addDrop.current = null
    }
  })
  const paper = (updated: Layout) => {
    void job('Fitting images', async () => {
      await tools.layout(doc.id, updated, setBusy)
      setLayout(updated)
      setMessage('')
    })
  }

  // Positions in the entry field refer to this grid, never to the source files.
  // Extraction can intentionally repeat or reverse a page range.
  const parsed = useMemo(() => {
    if (!range.trim()) return { groups: [], error: '' }
    try {
      return { groups: ranges(range, pages.length), error: '' }
    } catch (e) {
      return { groups: [], error: (e as Error).message }
    }
  }, [range, pages.length])
  const custom = mode === 'split' && byRange

  const requested = useMemo(() => parsed.groups.flat(), [parsed])
  const validEvery = Number.isInteger(+every) && +every >= 1 && +every <= pages.length
  const count =
    mode === 'split'
      ? custom
        ? parsed.groups.length
        : validEvery
          ? Math.ceil(pages.length / +every)
          : 0
      : mode === 'extract'
        ? requested.length
        : mode === 'images' && range.trim()
          ? requested.length
          : pages.length
  const valid = (count > 0 && !parsed.error) || (mode === 'split' && !custom && validEvery)
  const perform = () => {
    if (!valid || blocked) return
    setMessage('')
    void job('Choose a destination', async () => {
      const select = (ns: number[]) => ns.map((i) => pages[i])
      let status: string | null
      try {
        if (mode === 'images')
          status = await tools.images(
            doc.id,
            range.trim() ? select(requested) : pages,
            { format, dpi, quality },
            setBusy,
          )
        else {
          const groups =
            mode === 'all'
              ? [pages]
              : mode === 'extract'
                ? [select(requested)]
                : custom
                  ? parsed.groups.map(select)
                  : nums(count).map((i) => pages.slice(i * +every, (i + 1) * +every))
          status = await tools.export(doc.id, groups, mode === 'split', setBusy)
        }
      } catch (e) {
        setMessage(e instanceof Error ? e.message : String(e))
        return
      }
      if (status) {
        setMessage(status)
        if (mode === 'all' || (mode === 'split' && !custom)) {
          setSaved(pages)
          setSavedLayout(layout)
        }
      }
    })
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        blocked ||
        preview !== undefined ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement
      )
        return
      if (e.key === 'Escape') {
        if (selection.length) choose([])
        else back()
      }
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === 'k' && (mac ? e.metaKey : e.ctrlKey) && !doc.organize) {
          e.preventDefault()
          back('search')
        }
        if (e.key === 'a') {
          e.preventDefault()
          choose(nums(pages.length))
        }
        if (e.key === 'z') {
          e.preventDefault()
          undo()
        }
        if (e.key === 's') {
          e.preventDefault()
          perform()
        }
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  // Native file drops and HTML drag events compete in Tauri. Pointer
  // capture keeps page sorting independent of the desktop file drop target.
  const drag = useRef<{ index: number; x: number; y: number; over?: number } | null>(null)
  const [over, setOver] = useState<number>()
  const skipClick = useRef(false)
  const firstSelected = selection[0]
  const lastSelected = selection.at(-1) ?? 0
  return (
    <>
      <header className="editorHeader readerHeader">
        <div className="docTitle">
          {alone && (
            <button className="homeButton" aria-label="Home" title="Home" onClick={home}>
              <Kite logo />
            </button>
          )}
          <div className="filename">
            <strong>{files.length === 1 ? doc.name : files.length + ' files'}</strong>
            <small>
              {pages.length} {pages.length === 1 ? 'page' : 'pages'}
            </small>
          </div>
          {(alone || !doc.organize) && (
            <button
              className="icon closeFile"
              aria-label={doc.organize ? 'Close document' : 'Back to editor'}
              title={doc.organize ? 'Close' : 'Back to reading'}
              onClick={() => (doc.organize ? close() : back())}
            >
              <X />
            </button>
          )}
        </div>
        {doc.organize ? (
          <h1 className="pagesTitle">Organize pages</h1>
        ) : (
          <ModeSwitch mode="pages" pick={(next) => next !== 'pages' && back(next)} />
        )}
        <div className="headerTools">
          {utilities}
          {!doc.organize && <ToolsButton toggle={() => back('tools')} />}
          <button className="primary" onClick={() => add('picker')}>
            <FilePlus2 />
            Add files
          </button>
        </div>
      </header>
      <main className="workspace organizer">
        <div className="work">
          <div className="actions">
            <button
              className="reset"
              onClick={() => choose(selection.length ? [] : nums(pages.length))}
            >
              {selection.length ? 'Clear ' + selection.length : 'Select all'}
            </button>
            <span className="divider" />
            <button
              title="Move earlier"
              aria-label="Move earlier"
              className="icon"
              disabled={!selection.length || firstSelected === 0}
              onClick={() => move(firstSelected - 1)}
            >
              <ArrowLeft />
            </button>
            <button
              title="Move later"
              aria-label="Move later"
              className="icon"
              disabled={!selection.length || lastSelected === pages.length - 1}
              onClick={() => move(lastSelected + 2 - selection.length)}
            >
              <ArrowRight />
            </button>
            <button
              title="Rotate selected pages"
              aria-label="Rotate selected pages"
              className="icon"
              disabled={!selection.length}
              onClick={() =>
                edit(
                  pages.map((p, i) => (selected.has(i) ? { ...p, turns: (p.turns + 1) % 4 } : p)),
                  selection,
                )
              }
            >
              <RotateCw />
            </button>
            <button
              title="Duplicate selected pages"
              aria-label="Duplicate selected pages"
              className="icon"
              disabled={!selection.length}
              onClick={duplicate}
            >
              <Copy />
            </button>
            <button
              title="Remove selected pages"
              aria-label="Remove selected pages"
              className="icon"
              disabled={!selection.length || selected.size === pages.length}
              onClick={() => edit(pages.filter((_, i) => !selected.has(i)))}
            >
              <Trash2 />
            </button>
            <span className="space" />
            <button
              title="Undo"
              aria-label="Undo"
              className="icon"
              disabled={!history.length}
              onClick={undo}
            >
              <Undo2 />
            </button>
            <button
              className="reset"
              disabled={pages === start && !selection.length}
              onClick={() => edit(start)}
            >
              Reset
            </button>
          </div>
          <div className="jumpBar">
            {selection.length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  move(+target - 1)
                }}
              >
                <label>
                  Move to{' '}
                  <input
                    type="number"
                    aria-label="Move to position"
                    min={1}
                    max={pages.length - selected.size + 1}
                    value={target}
                    required
                    onChange={(e) => setTarget(e.target.value)}
                  />
                </label>
                <button>Move</button>
              </form>
            ) : (
              <span>Drag to reorder · Shift-click for a range</span>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                scrollTo(+jump - 1)
                setJump('')
              }}
            >
              <label>
                Page{' '}
                <input
                  type="number"
                  aria-label="Jump to page"
                  min={1}
                  max={pages.length}
                  required
                  value={jump}
                  onChange={(e) => setJump(e.target.value)}
                />
              </label>
              <button>Go</button>
            </form>
          </div>
          <div
            ref={box.ref}
            className="pageGrid"
            onScroll={(e) => setOffset(e.currentTarget.scrollTop)}
            onPointerMove={(e) => {
              const d = drag.current
              if (!d || (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6 && d.over === undefined))
                return
              const el = e.currentTarget,
                rect = el.getBoundingClientRect()
              if (e.clientY < rect.top + 28) el.scrollTop -= 22
              if (e.clientY > rect.bottom - 28) el.scrollTop += 22
              const row = Math.floor((e.clientY - rect.top + el.scrollTop) / rowHeight)
              const col = Math.max(
                0,
                Math.min(
                  columns - 1,
                  Math.floor((e.clientX - rect.left - 12) / ((el.clientWidth - 24) / columns)),
                ),
              )
              d.over = Math.max(0, Math.min(pages.length - 1, row * columns + col))
              setOver(d.over)
            }}
            onPointerCancel={() => {
              drag.current = null
              setOver(undefined)
            }}
            onPointerUp={() => {
              const d = drag.current
              drag.current = null
              setOver(undefined)
              if (!d || d.over === undefined) return
              skipClick.current = true
              if (d.index === d.over) return
              const from = selected.has(d.index) ? selection : [d.index]
              const drop = d.over
              const at = drop - from.filter((i) => i < drop).length + (d.index < drop ? 1 : 0)
              move(at, from)
            }}
          >
            <div
              style={{
                height: Math.ceil(pages.length / columns) * rowHeight,
                position: 'relative',
                margin: '0 12px',
              }}
            >
              {nums(Math.max(0, end - first)).map((j) => {
                const i = j + first,
                  p = pages[i],
                  source = fileMap.get(p.id)!,
                  origin = source.name + (source.image ? '' : ' · ' + p.page)
                return (
                  <div
                    key={i}
                    className={'pageTile' + (over === i ? ' landing' : '')}
                    style={{
                      width: 100 / columns + '%',
                      left: ((i % columns) * 100) / columns + '%',
                      top: Math.floor(i / columns) * rowHeight,
                      height: rowHeight,
                    }}
                  >
                    <button
                      className="tile"
                      aria-pressed={selected.has(i)}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return
                        skipClick.current = false
                        drag.current = { index: i, x: e.clientX, y: e.clientY }
                        e.currentTarget.setPointerCapture(e.pointerId)
                      }}
                      onClick={(e) => {
                        if (skipClick.current && e.detail) {
                          skipClick.current = false
                          return
                        }
                        click(i, e.shiftKey)
                      }}
                    >
                      <span className="tick">{selected.has(i) && <Check />}</span>
                      <span className="thumbFrame" aria-hidden="true">
                        <Sheet
                          key={[p.id, p.page, layout.paper, layout.margin].join(':')}
                          client={client}
                          doc={source}
                          reader={readerFor(source)}
                          n={p.page}
                          turns={p.turns}
                          width={122}
                          height={146}
                          thumbnail
                        />
                      </span>
                      <strong>
                        <span className="visuallyHidden">Select page </span>
                        {i + 1}
                      </strong>
                      <span className="origin" title={source.name}>
                        {origin}
                      </span>
                    </button>
                    <button
                      className="enlarge icon"
                      title="Preview"
                      aria-label={'Preview page ' + (i + 1)}
                      onClick={() => setPreview(i)}
                    >
                      <Maximize2 />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
        <section className="sizePanel arrangePanel" aria-label="Page export">
          <h2>Export</h2>
          <div className="modes">
            {modes.map(([value, label, Icon]) => (
              <button
                key={value}
                aria-pressed={mode === value}
                onClick={() => {
                  setMode(value)
                  setMessage('')
                }}
              >
                <Icon />
                {label}
              </button>
            ))}
          </div>
          {mode === 'all' && (
            <p>Save every page in grid order as one PDF. Add files to merge them.</p>
          )}
          {mode === 'split' && (
            <>
              <div className="mode scope">
                <button
                  aria-pressed={!byRange}
                  onClick={() => {
                    setByRange(false)
                    setMessage('')
                  }}
                >
                  Every N pages
                </button>
                <button
                  aria-pressed={byRange}
                  onClick={() => {
                    setByRange(true)
                    setMessage('')
                  }}
                >
                  By range
                </button>
              </div>
              {!byRange && (
                <label>
                  Pages per PDF
                  <input
                    type="number"
                    min={1}
                    max={pages.length}
                    value={every}
                    onChange={(e) => setEvery(e.target.value)}
                  />
                </label>
              )}
              <p>
                {custom
                  ? 'Each comma-separated group becomes a PDF.'
                  : 'Split the whole grid into numbered PDFs.'}
              </p>
            </>
          )}
          {mode === 'extract' && (
            <p>Save only the chosen pages in one PDF, in the order you enter below.</p>
          )}
          {mode === 'images' && (
            <>
              <div className="imageSettings">
                <label>
                  Format
                  <select
                    value={format}
                    onChange={(e) => setFormat(e.target.value as 'png' | 'jpg')}
                  >
                    <option value="png">PNG</option>
                    <option value="jpg">JPG</option>
                  </select>
                </label>
                <label>
                  Resolution
                  <select value={dpi} onChange={(e) => setDpi(+e.target.value)}>
                    {[72, 96, 150, 200, 300, 450, 600].map((n) => (
                      <option key={n} value={n}>
                        {n} dpi
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {format === 'jpg' && (
                <label>
                  JPEG quality · {quality}%
                  <input
                    type="range"
                    min={70}
                    max={100}
                    value={quality}
                    onChange={(e) => setQuality(+e.target.value)}
                  />
                </label>
              )}
              <p>
                One numbered {format.toUpperCase()} per page on white.{' '}
                {format === 'png'
                  ? 'PNG keeps rendered pixels lossless.'
                  : 'JPEG uses lossy compression.'}{' '}
                Up to 24 MP per page.
              </p>
            </>
          )}
          {(mode !== 'split' || custom) && (
            <>
              <label className="rangeField">
                {mode === 'images'
                  ? 'Pages · blank for all'
                  : mode === 'all'
                    ? 'Select pages to edit'
                    : 'Page ranges'}
                <input
                  aria-label="Page ranges"
                  placeholder={pages.length > 4 ? '1-3, 5' : pages.length > 1 ? '1-2' : '1'}
                  value={range}
                  onChange={(e) => {
                    const value = e.target.value
                    setRange(value)
                    try {
                      const list = ranges(value, pages.length).flat()
                      setSelection([...new Set(list)].sort((a, b) => a - b))
                    } catch {
                      setSelection([])
                    }
                  }}
                />
              </label>
              {parsed.error ? (
                <small role="alert">{parsed.error}</small>
              ) : (
                <small>Use the numbers below each preview.</small>
              )}
            </>
          )}
          {files.length > 1 && (mode !== 'split' || custom) && (
            <label>
              Select a file’s pages
              <select
                value=""
                onChange={(e) => {
                  const list = pages.flatMap((p, i) => (p.id === Number(e.target.value) ? [i] : []))
                  choose(list)
                  if (list.length) scrollTo(list[0])
                }}
              >
                <option disabled value="">
                  Choose a source…
                </option>
                {files.map((f, i) => (
                  <option key={f.id} value={f.id}>
                    {i + 1}. {f.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {images && (
            <>
              <h3>Image placement</h3>
              <div className="imageSettings">
                <label>
                  Fit to
                  <select
                    value={layout.paper}
                    onChange={(e) => paper({ ...layout, paper: e.target.value as Layout['paper'] })}
                  >
                    <option value="original">300 dpi</option>
                    <option value="a4">A4</option>
                    <option value="letter">Letter</option>
                  </select>
                </label>
                <label>
                  Margin
                  <select
                    value={layout.margin}
                    onChange={(e) => paper({ ...layout, margin: +e.target.value })}
                  >
                    {[0, 5, 10, 15, 20, 25].map((m) => (
                      <option key={m} value={m}>
                        {m} mm
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <small>
                Original image pixels are preserved. Fit and margins apply to images only.
              </small>
            </>
          )}
          <div className="arrangeSave">
            <button className="primary full" disabled={!valid} onClick={perform}>
              {mode === 'all'
                ? 'Save PDF'
                : mode === 'extract'
                  ? 'Extract ' + count + ' page' + (count === 1 ? '' : 's')
                  : mode === 'split'
                    ? 'Save ' + count + ' PDF' + (count === 1 ? '' : 's')
                    : 'Export ' + count + ' image' + (count === 1 ? '' : 's')}
            </button>
            <small>
              {mode === 'images'
                ? 'Choose an output folder. Existing files are never replaced.'
                : (mode === 'split' ? 'Choose an output folder. Existing files are kept. ' : '') +
                  'Bookmarks, tags and internal links may be lost.'}
            </small>
            {message && (
              <p role="status" ref={exportNote}>
                {message}
              </p>
            )}
          </div>
        </section>
        {preview !== undefined && (
          <Preview
            doc={fileMap.get(pages[preview].id)!}
            refPage={pages[preview]}
            client={client}
            reader={readerFor(fileMap.get(pages[preview].id)!)}
            close={() => setPreview(undefined)}
          />
        )}
      </main>
    </>
  )
}
