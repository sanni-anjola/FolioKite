import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FilePlus2,
  FileText,
  Image,
  LoaderCircle,
} from 'lucide-react'
import { Reader, type Client, type DocumentInfo } from '@foliokite/client'
import { reveal } from './reveal'
import { alike, compareText, lookDifferent, type Change } from './difference'
import { offstage, wordsOf, type Word } from './words'
import './compare.css'

const most = 300
const mostWords = 4000

type Found = {
  changes: Change[]
  pairs: Map<number, number>
  /** Pages whose pictures were left out, because their text moved. */
  moved: number
  silent: [boolean, boolean]
}

async function read(reader: Reader, pages: number, signal: AbortSignal, step: () => void) {
  const list: Word[][] = []
  for (let n = 1; n <= pages; n++) {
    list.push(await offstage(reader, n, signal, (layer, frame) => wordsOf(layer, frame, mostWords)))
    signal.throwIfAborted()
    step()
  }
  return list
}
function pixels(canvas: HTMLCanvasElement, width = canvas.width, height = canvas.height) {
  if (width === canvas.width && height === canvas.height)
    return canvas.getContext('2d')!.getImageData(0, 0, width, height)
  const small = document.createElement('canvas')
  small.width = width
  small.height = height
  const c = small.getContext('2d')!
  c.drawImage(canvas, 0, 0, width, height)
  return c.getImageData(0, 0, width, height)
}
const order = (list: Change[]) =>
  list.sort(({ sides: [a, b] }, { sides: [c, d] }) => {
    const top = (s: typeof a) => s.places.find((p) => p.page === s.page)?.box.y ?? 0
    return a.page - c.page || top(a) - top(c) || b.page - d.page || top(b) - top(d)
  })

async function compareFiles(
  readers: [Reader, Reader],
  pages: [number, number],
  signal: AbortSignal,
  report: (text: string) => void,
  found: (value: Found) => void,
) {
  let done = 0
  const step = () => report('Reading page ' + ++done + ' of ' + (pages[0] + pages[1]))
  const texts = await Promise.all([0, 1].map((i) => read(readers[i], pages[i], signal, step)))
  report('Comparing the words')
  await new Promise((resolve) => setTimeout(resolve))
  signal.throwIfAborted()
  const { changes, pairs, still, moved } = compareText(texts[0], texts[1])
  const silent = texts.map((list) => !list.some((words) => words.length)) as [boolean, boolean]
  let skipped = moved
  const show = () =>
    found({ changes: order([...changes]), pairs: new Map(pairs), moved: skipped, silent })
  show()

  // Pages without words match by how they look.
  const bare = texts.map((list) => list.flatMap((words, i) => (words.length ? [] : [i + 1])))
  if (bare[0].length || bare[1].length) {
    const looks = await Promise.all(
      bare.map(async (list, i) => {
        const result: Uint8ClampedArray[] = []
        for (const n of list) {
          report('Looking at page ' + n)
          const canvas = await readers[i].picture(n, { side: 160 }, signal)
          result.push(pixels(canvas, 24, 24).data)
        }
        return result
      }),
    )
    const taken = [new Set<number>(), new Set<number>()]
    for (const [i, j] of alike(looks[0], looks[1])) {
      const [p, q] = [bare[0][i], bare[1][j]]
      taken[0].add(p)
      taken[1].add(q)
      pairs.set(p, q)
      still.push([p, q])
    }
    // The page that a missing one would follow.
    const near = (side: 0 | 1, n: number) => {
      const known = [...pairs]
        .map(([p, q]) => (side ? [q, p] : [p, q]))
        .filter(([p]) => p < n)
        .sort((a, b) => b[0] - a[0])[0]
      return known?.[1] ?? 1
    }
    const page = { x: 0, y: 0, width: 1, height: 1 }
    for (const side of [0, 1] as const)
      for (const n of bare[side]) {
        if (taken[side].has(n)) continue
        const here = { page: n, text: 'A page without text', places: [{ page: n, box: page }] }
        const there = { page: near(side, n), text: '', places: [] }
        changes.push({
          kind: side ? 'added' : 'removed',
          sides: side ? [there, here] : [here, there],
        })
      }
    show()
  }
  still.sort((a, b) => a[0] - b[0])
  for (const [i, [p, q]] of still.entries()) {
    report('Comparing pictures, page ' + (i + 1) + ' of ' + still.length)
    const first = await readers[0].picture(p, { side: 1100 }, signal)
    const second = await readers[1].picture(q, { side: 1100 }, signal)
    if (Math.abs(first.width / first.height - second.width / second.height) > 0.01) {
      skipped++
      continue
    }
    const known = changes.flatMap(({ sides: [a, b] }) => [
      ...a.places.filter((v) => v.page === p),
      ...b.places.filter((v) => v.page === q),
    ])
    const boxes = lookDifferent(
      pixels(first),
      pixels(second, first.width, first.height),
      known.map((v) => v.box),
    )
    first.width = second.width = 0
    if (!boxes.length) continue
    changes.push({
      kind: 'picture',
      sides: [
        { page: p, text: '', places: boxes.map((box) => ({ page: p, box })) },
        { page: q, text: '', places: boxes.map((box) => ({ page: q, box })) },
      ],
    })
    show()
  }
  show()
}

function Pane({
  reader,
  name,
  page,
  pages,
  side,
  changes,
  chosen,
  pick,
}: {
  reader: Reader
  name: string
  page: number
  pages: number
  /** Which side of each change this is. */
  side: 0 | 1
  changes: { change: Change; index: number; kind: Change['kind'] }[]
  chosen?: number
  pick: (index: number) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const holder = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [drawn, setDrawn] = useState<{ page: number; reader: Reader }>()
  const [error, setError] = useState(false)
  useLayoutEffect(() => {
    const el = scroller.current!
    const watch = new ResizeObserver(() => setWidth(el.clientWidth - 32))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  useEffect(() => {
    if (width < 40) return
    const control = new AbortController()
    setError(false)
    // Wait until a change of the window size is over.
    const timer = setTimeout(
      () =>
        void reader
          .picture(page, { width: Math.round(width * (devicePixelRatio || 1)) }, control.signal, 0)
          .then(
            (canvas) => {
              canvas.setAttribute('aria-label', name + ', page ' + page)
              canvas.setAttribute('role', 'img')
              holder.current?.replaceChildren(canvas)
              setDrawn({ page, reader })
            },
            () => control.signal.aborted || setError(true),
          ),
      60,
    )
    return () => {
      clearTimeout(timer)
      control.abort()
    }
  }, [reader, page, width])
  const ready = drawn?.page === page && drawn.reader === reader
  useEffect(() => {
    if (ready) reveal(scroller.current?.querySelector('.difference[data-chosen]'), 'center')
  }, [ready, chosen])
  return (
    <section className="comparePane" aria-label={name}>
      <header>
        <FileText />
        <strong title={name}>{name}</strong>
        <small>
          Page {page} of {pages}
        </small>
      </header>
      <div className="compareScroll" ref={scroller} tabIndex={0}>
        {error && <p>This page could not be shown.</p>}
        <div className={'comparePage' + (ready ? '' : ' loading')}>
          <div ref={holder} />
          {ready &&
            changes.flatMap(({ change, index, kind }) =>
              change.sides[side].places
                .filter((v) => v.page === page)
                .map(({ box, gap }, i) => (
                  <span
                    key={index + ':' + i}
                    className={'difference' + (gap ? ' gap' : '')}
                    data-kind={kind}
                    data-chosen={index === chosen ? '' : undefined}
                    style={{
                      left: box.x * 100 + '%',
                      top: box.y * 100 + '%',
                      width: box.width * 100 + '%',
                      height: box.height * 100 + '%',
                    }}
                    onClick={() => pick(index)}
                  />
                )),
            )}
        </div>
      </div>
    </section>
  )
}

const names = { added: 'Added', removed: 'Removed', changed: 'Changed', picture: 'Looks different' }
const flipped = {
  added: 'removed',
  removed: 'added',
  changed: 'changed',
  picture: 'picture',
} as const

export type Others = {
  /** Other files that are open now. */
  files: DocumentInfo[]
  /** Open one more behind this one. */
  add: () => Promise<DocumentInfo | undefined>
}

export function CompareFiles({
  client,
  reader,
  doc,
  page: first,
  others,
  unsaved,
  busy,
  close,
}: {
  client: Client
  reader: Reader
  doc: DocumentInfo
  page: number
  others: Others
  unsaved: boolean
  /** Something in front takes the keyboard. */
  busy: boolean
  close: (page: number) => void
}) {
  const [otherId, setOther] = useState<number>()
  const other = others.files.find((file) => file.id === otherId)
  // Another tab can close the file while it is compared here.
  const lost = otherId !== undefined && !other
  const [same, setSame] = useState(false)
  const [found, setFound] = useState<Found>()
  const [stage, setStage] = useState('')
  const [failed, setFailed] = useState(false)
  const [swapped, swap] = useState(false)
  const [chosen, choose] = useState<number>()
  const [at, setAt] = useState<[number, number]>([first, 1])
  const second = useMemo(
    () => other && new Reader(client, { ...other, reader: other.reader }),
    [client, other?.id],
  )
  useEffect(() => () => second?.close(), [second])
  useEffect(() => {
    setFound(undefined)
    choose(undefined)
    setFailed(false)
    if (!second || !other) return
    const control = new AbortController()
    let started = false
    compareFiles(
      [reader, second],
      [Math.min(doc.pages, most), Math.min(other.pages, most)],
      control.signal,
      setStage,
      (value) => {
        if (control.signal.aborted) return
        setFound(value)
        if (started) return
        started = true
        setAt([first, value.pairs.get(first) ?? Math.min(first, other.pages)])
      },
    ).then(
      () => control.signal.aborted || setStage(''),
      () => {
        if (control.signal.aborted) return
        setStage('')
        setFailed(true)
      },
    )
    return () => control.abort()
  }, [reader, second])

  const root = useRef<HTMLDivElement>(null)
  useEffect(() => root.current?.focus(), [other?.id])
  // New entries sort in between while pictures are compared, so keep the change itself.
  const picked = useRef<Change>(undefined)
  const changes = found?.changes ?? []
  const selected = chosen === undefined ? undefined : changes.indexOf(picked.current!)
  const pick = (index: number) => {
    const change = changes[index]
    if (!change) return
    picked.current = change
    choose((n) => (n ?? 0) + 1)
    setAt([change.sides[0].page, change.sides[1].page])
    reveal(document.getElementById('change-' + index))
  }
  const step = (by: 1 | -1) => {
    if (!changes.length) return
    if (selected === undefined || selected < 0) {
      const next = changes.findIndex((c) => c.sides[0].page >= at[0])
      return pick(next < 0 ? 0 : next)
    }
    pick((selected + by + changes.length) % changes.length)
  }
  const [L, R] = swapped ? ([1, 0] as const) : ([0, 1] as const)
  const files = other && [doc, other]
  const turn = (by: 1 | -1) => {
    if (!files || !found) return
    const lead = Math.min(files[L].pages, Math.max(1, at[L] + by))
    const forth = [...found.pairs].map(([a, b]) => (L ? [b, a] : [a, b]))
    const mate =
      forth.find(([a]) => a === lead)?.[1] ??
      Math.min(files[R].pages, Math.max(1, at[R] + (lead === at[L] ? 0 : by)))
    setAt(L ? [mate, lead] : [lead, mate])
  }
  const shown = changes.map((change, index) => ({
    change,
    index,
    kind: swapped ? flipped[change.kind] : change.kind,
  }))
  const cut = files?.some((file) => file.pages > most)
  const why = (file: DocumentInfo) =>
    file.permissions?.copy === false ? 'Copying its text is not allowed.' : undefined
  return (
    <div
      className="compareView"
      role="region"
      aria-label="Compare files"
      ref={root}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (busy) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close(at[0])
        } else if (e.key === 'n' || e.key === 'p') step(e.key === 'n' ? 1 : -1)
      }}
    >
      <header>
        <button className="toolBtn" onClick={() => close(at[0])}>
          <ChevronLeft />
          Close comparison
        </button>
        {files && (
          <div className="compareSteps">
            <span role="status">
              {found
                ? changes.length === 1
                  ? '1 change'
                  : changes.length + ' changes'
                : failed
                  ? ''
                  : 'Comparing…'}
            </span>
            <button
              className="icon"
              aria-label="Previous change"
              title="Previous change (P)"
              disabled={!changes.length}
              onClick={() => step(-1)}
            >
              <ChevronUp />
            </button>
            <button
              className="icon"
              aria-label="Next change"
              title="Next change (N)"
              disabled={!changes.length}
              onClick={() => step(1)}
            >
              <ChevronDown />
            </button>
          </div>
        )}
        {files && (
          <span className="compareRight">
            <button className="toolBtn" onClick={() => swap(!swapped)}>
              <ArrowLeftRight />
              Swap sides
            </button>
            <button className="toolBtn" onClick={() => setOther(undefined)}>
              Other file
            </button>
          </span>
        )}
      </header>
      {!files || !second ? (
        <div className="comparePick">
          <h1>Compare files</h1>
          <p>
            See what changed between <b>{doc.name}</b> and another version of it.
          </p>
          {lost && <p role="alert">The other file was closed.</p>}
          {same && <p role="alert">That is the file you are reading. Choose another one.</p>}
          {others.files.map((file) => (
            <button key={file.id} disabled={!!why(file)} onClick={() => setOther(file.id)}>
              <FileText />
              <span>
                <strong>{file.name}</strong>
                <small>
                  {why(file) ??
                    file.pages + (file.pages === 1 ? ' page' : ' pages') + ' · open now'}
                </small>
              </span>
            </button>
          ))}
          <button
            onClick={() =>
              void others.add().then((file) => {
                setSame(file?.id === doc.id)
                if (file && file.id !== doc.id && !why(file)) setOther(file.id)
              })
            }
          >
            <FilePlus2 />
            <span>
              <strong>Choose a file…</strong>
              <small>It opens in its own tab</small>
            </span>
          </button>
          {unsaved && <small>Changes you haven’t saved are not compared.</small>}
        </div>
      ) : (
        <div className="compareBody">
          <aside aria-label="Changes">
            {stage && (
              <p className="compareStage" role="status">
                <LoaderCircle className="spin" />
                {stage}
              </p>
            )}
            {failed && <p role="alert">The files could not be compared to the end.</p>}
            {found && !stage && !failed && !changes.length && (
              <p className="compareSame">
                <strong>No differences found</strong>
                The words are the same{found.moved ? '.' : ', and the pages look the same.'}
              </p>
            )}
            {found?.silent.some(Boolean) && !(found.silent[0] && found.silent[1]) && (
              <p>
                {files[found.silent[0] ? 0 : 1].name} has no searchable text. Recognize its text
                first to compare the words.
              </p>
            )}
            <ol>
              {shown.map(({ change, index, kind }) => {
                const [a, b] = [change.sides[L], change.sides[R]]
                return (
                  <li key={index}>
                    <button
                      id={'change-' + index}
                      data-kind={kind}
                      aria-current={index === selected ? 'true' : undefined}
                      onClick={() => pick(index)}
                    >
                      <span className="row">
                        <strong>{names[kind]}</strong>
                        <small>
                          {kind === 'added'
                            ? 'Page ' + b.page
                            : a.page === b.page || kind === 'removed'
                              ? 'Page ' + a.page
                              : 'Pages ' + a.page + ' → ' + b.page}
                        </small>
                      </span>
                      {kind === 'picture' && (
                        <span className="quiet">
                          <Image /> A picture, line or mark
                        </span>
                      )}
                      {kind !== 'picture' && a.text && <del>{a.text}</del>}
                      {kind !== 'picture' && b.text && <ins>{b.text}</ins>}
                    </button>
                  </li>
                )
              })}
            </ol>
            {found && !stage && (
              <small>
                {cut && 'Only the first ' + most + ' pages of each file are compared. '}
                {found.moved > 0 &&
                  'On ' +
                    (found.moved === 1 ? '1 page' : found.moved + ' pages') +
                    ' the text moved, so pictures there are not compared. '}
                Page numbers are left out. Moved text counts as removed and added.
                {unsaved && ' Changes you haven’t saved are not compared.'}
              </small>
            )}
          </aside>
          {([L, R] as const).map((side) => (
            <Pane
              key={side}
              side={side}
              reader={side ? second : reader}
              name={files[side].name}
              page={Math.min(at[side], files[side].pages)}
              pages={files[side].pages}
              changes={shown}
              chosen={selected}
              pick={pick}
            />
          ))}
          {found && (
            <div className="compareTurn" role="group" aria-label="Pages">
              <button className="icon" aria-label="Previous pages" onClick={() => turn(-1)}>
                <ChevronLeft />
              </button>
              <span>Page {at[L]}</span>
              <button className="icon" aria-label="Next pages" onClick={() => turn(1)}>
                <ChevronRight />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
