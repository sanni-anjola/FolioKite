import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AudioLines,
  Bookmark,
  BookOpen,
  BookOpenText,
  Crop,
  EyeOff,
  FileBadge,
  FileOutput,
  GalleryVertical,
  GitCompareArrows,
  Hash,
  Highlighter,
  Image,
  LayoutGrid,
  LoaderCircle,
  LockKeyhole,
  MessageSquareText,
  Minimize2,
  Printer,
  RotateCcw,
  RotateCw,
  Scaling,
  ScanText,
  Scissors,
  Search,
  ShieldCheck,
  Signature,
  Stamp,
  TableOfContents,
  Undo2,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  paint,
  sharpen,
  Reader,
  type Client,
  type PageBox,
  type PageSize,
  type Picture,
  type Spot,
  type DocumentInfo,
  type Rotation,
  type Task,
  type Word,
  type Analysis,
  type Output,
  type Place,
} from '@foliokite/client'
import { reveal } from './reveal'
import { confirmDiscard } from './confirm'
import { OcrPanel } from './OcrPanel'
import { SizePanel } from './SizePanel'
import { Outline, PrintDialog, markText, type Match } from './Reading'
import { FindBar } from './Search'
import { BookmarkPanel, useBookmarks } from './Bookmarks'
import {
  actual,
  clampZoom,
  firstView,
  nextZoom,
  useGeometry,
  usePageSizes,
  useReadingPosition,
  useStage,
  type Hold,
  type Paper,
  type View,
} from './layout'
import './reader.css'
import { Certificates } from './Certificates'
import { PasswordDialog } from './PasswordDialog'
import { size } from './App'
import { FormBar, FormLayer, NextField, useFormDraft } from './Forms'
import { useMarks, MarkContext, MarkDock, MarkLayer } from './FillSign'
import { SignatureDialog } from './SignatureDialog'
import { StampDialog } from './StampDialog'
import { CropLayer, CropPanel, useCrop } from './Crop'
import { NumberLayer, NumberPanel, type Numbers } from './Numbers'
import { RedactLayer, RedactPanel, useRedaction } from './Redact'
import {
  useReview,
  CommentDialog,
  CommentPanel,
  ReviewContext,
  ReviewDock,
  ReviewLayer,
} from './Review'
import { useGestures } from './gestures'
import { Kite } from './Landscape'
import { ModeSwitch, type Mode } from './Modes'
import type { OrganizerMode } from './Organizer'
import { ToolsPage, type Tool, type ToolGroup } from './ToolsPage'
import { ViewBar } from './ViewBar'
import { ReaderMode } from './ReaderMode'
import { CompareFiles, type Others } from './CompareFiles'
import { canSpeak } from './speech'
import './editor.css'
import type { Review, FormChanges, FormPage, PageMark } from '@foliokite/client'

type Source = { client: Client; doc: DocumentInfo }
type Props = Source & {
  utilities: ReactNode
  organize?: (plan: Rotation, dirty: boolean, page: number, start?: OrganizerMode) => void
  close: () => void
  home: () => void
  /** Whether people can see this file now. A hidden one draws nothing. */
  active: boolean
  /** Whether this is the only open file, so that it carries its own controls. */
  alone: boolean
  place?: Place
  leave: React.RefObject<(() => void) | null>
  blocked: boolean
  lockDocument: () => void
  onDirty: (value: boolean) => void
  saveDraft: React.RefObject<(() => Promise<boolean>) | null>
  save: (
    plan: Rotation,
    markSaved: (printId?: number) => void,
    output:
      | { kind: 'copy'; resultId?: number }
      | { kind: 'protected'; password: string }
      | { kind: 'form'; changes: FormChanges }
      | { kind: 'review'; review: Review }
      | { kind: 'marks'; marks: PageMark[] },
  ) => Promise<boolean>
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  setBusy: (stage: string) => void
  notify: (text: string) => void
  /** A mode picked while the page organizer was open. */
  request?: Mode
  requested: () => void
  paper: Paper
  setPaper: (paper: Paper) => void
  others: Others
}

export function useBox() {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setBox(entry.contentRect))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  return { ref, width: box.width, height: box.height }
}

// The size of a page before its turn, inside a box measured after it.
function fitted(turns: number, width: number, height: number, ratio: number) {
  const w = Math.min(turns % 2 ? height : width, (turns % 2 ? width : height) * ratio)
  return { width: w, height: w / ratio }
}

// Pixels in a point that make a page as sharp as the screen, within a limit on
// memory. At 4 bytes a pixel the largest picture takes about 96 MB.
function density({ width, height }: PageBox, scale: number, shown: number) {
  const area = Math.min(24_000_000, 48_000_000 / shown)
  return Math.min(
    scale * (window.devicePixelRatio || 1),
    Math.sqrt(area / (width * height)),
    16000 / Math.max(width, height),
  )
}

export function Sheet({
  client,
  doc,
  n,
  turns,
  width,
  height,
  thumbnail = false,
  reader,
  navigate,
  match,
  measured,
  draft,
  marks,
  review,
  scale,
  shown = 1,
  highlight,
  night = false,
  over,
  front,
}: Source & {
  n: number
  turns: number
  width: number
  height: number
  thumbnail?: boolean
  reader?: Reader
  navigate?: (to: number | string, dest?: unknown) => void
  match?: Match
  measured?: (n: number, size: PageBox) => void
  draft?: ReturnType<typeof useFormDraft>
  review?: ReturnType<typeof useReview>
  marks?: ReturnType<typeof useMarks>
  /** Screen pixels in a point, for a page of this size. */
  scale?: (n: number, size: PageBox) => number
  /** How many pages share the memory for sharp pictures. */
  shown?: number
  highlight?: Word
  /** Keep photos in their own colors on a dark page. */
  night?: boolean
  /** Drawn on the page and turned with it. */
  over?: ReactNode
  /** Drawn over the page as people see it. */
  front?: ReactNode
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [natural, setNatural] = useState<PageBox>()
  const ratio = natural ? natural.width / natural.height : 0
  const [pictures, setPictures] = useState<Picture[]>([])
  const [error, setError] = useState('')
  const [dimensions, setDimensions] = useState<PageSize>()
  const [formPage, setFormPage] = useState<FormPage>()
  const overlay = useRef<HTMLDivElement>(null)
  const latest = useRef({ navigate, measured, scale, shown })
  latest.current = { navigate, measured, scale, shown }
  const painted = useRef(0)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    setError('')
    return paint(
      client,
      doc.id,
      n,
      ref.current!,
      thumbnail,
      (size, found) => {
        setPictures(found ?? [])
        setNatural((old) => (old?.width === size.width && old.height === size.height ? old : size))
        refresh((v) => v + 1)
      },
      setError,
      reader,
      overlay.current
        ? {
            root: overlay.current,
            dimensions: setDimensions,
            widgets: doc.fields ? setFormPage : undefined,
            navigate: (target, dest) => latest.current.navigate?.(target, dest),
          }
        : undefined,
      scale &&
        ((size) => {
          const { scale, shown } = latest.current
          return (painted.current = density(size, scale!(n, size), shown))
        }),
    )
  }, [client, doc.id, n, thumbnail, reader])
  useLayoutEffect(() => {
    if (overlay.current && revision)
      markText(overlay.current, match?.query ?? '', match?.page === n ? match.index : -1)
  }, [revision, match, n])
  useLayoutEffect(() => {
    if (natural) latest.current.measured?.(n, natural)
  }, [n, natural])
  const { width: w, height: h } = fitted(
    turns,
    width,
    height,
    ratio || (turns % 2 ? height / width : width / height),
  )
  // Draw again once a zoom has settled, and only when the change would show.
  const wanted = natural && scale ? density(natural, w / natural.width, shown) : 0
  useEffect(() => {
    const now = painted.current
    if (!wanted || !now || !reader || (wanted < now * 1.03 && wanted > now * 0.55)) return
    let stop: (() => void) | undefined
    const timer = setTimeout(() => {
      stop = sharpen(reader, n, ref.current!, wanted, () => {
        painted.current = wanted
      })
    }, 180)
    return () => {
      clearTimeout(timer)
      stop?.()
    }
  }, [wanted, reader, n])
  return (
    <div className="sheet" style={{ width: turns % 2 ? h : w, height: turns % 2 ? w : h }}>
      <canvas
        aria-label={'Preview of page ' + n}
        ref={ref}
        style={{
          width: w,
          height: h,
          transform: 'rotate(' + turns * 90 + 'deg)',
          opacity: ratio ? 1 : 0,
        }}
      />
      {night && ratio > 0 && pictures.length > 0 && (
        <div
          className="pictures"
          style={{ width: w, height: h, transform: 'rotate(' + turns * 90 + 'deg)' }}
        >
          {pictures.map((p, i) => (
            <span
              key={i}
              style={{
                left: p.x * 100 + '%',
                top: p.y * 100 + '%',
                width: p.width * 100 + '%',
                height: p.height * 100 + '%',
              }}
            />
          ))}
        </div>
      )}
      {reader && !thumbnail && doc.permissions?.copy !== false && (
        <div
          className={review ? 'overlayFrame reviewing' : 'overlayFrame'}
          style={{ width: w, height: h, transform: 'rotate(' + turns * 90 + 'deg)' }}
        >
          <div
            ref={overlay}
            className="pageLayers"
            style={{ transform: 'scale(calc(' + w + ' / var(--page-width)))' }}
          />
          {review && dimensions && ratio > 0 && (
            <ReviewLayer draft={review} n={n} size={dimensions} turns={turns} width={w} />
          )}
          {formPage && draft && <FormLayer draft={draft} page={formPage} n={n} width={w} />}
          {ratio > 0 && over}
        </div>
      )}
      {ratio > 0 && front}
      {ratio > 0 && dimensions && marks && (
        <MarkLayer draft={marks} n={n} size={dimensions} turns={turns} width={turns % 2 ? h : w} />
      )}
      {ratio > 0 && highlight && (
        <span
          className="ocrMark"
          ref={(el) => {
            reveal(el)
          }}
          style={{
            left: highlight.x * 100 + '%',
            top: highlight.y * 100 + '%',
            width: highlight.width * 100 + '%',
            height: highlight.height * 100 + '%',
          }}
        />
      )}
      {!ratio &&
        (error ? (
          <span className="previewError">{thumbnail ? '—' : error}</span>
        ) : (
          <LoaderCircle className="spin" />
        ))}
    </div>
  )
}

const empty: Rotation = { all: 0, overrides: {} }
const angle = (p: Rotation, n: number) => p.overrides[n] ?? p.all
const step = 160
type Panel = 'contents' | 'thumbs' | 'bookmarks' | 'comments'
export function Editor({
  client,
  doc,
  utilities,
  organize,
  close,
  home,
  active,
  alone,
  place,
  leave,
  save,
  saveDraft,
  onDirty,
  blocked,
  lockDocument,
  job,
  setBusy,
  notify,
  request,
  requested,
  paper,
  setPaper,
  others,
}: Props) {
  const [page, setPage] = useState(1)
  const [view, setView] = useState(firstView)
  // Counts every time the reader picks another view, as opposed to a zoom.
  const [viewed, setViewed] = useState(0)
  const [panel, setPanel] = useState<Panel | undefined>(
    window.innerWidth >= 1000 ? 'thumbs' : undefined,
  )
  const [menu, setMenu] = useState(false)
  const [full, setFull] = useState(false)
  /** The document as plain text, on its own or read out. */
  const [reading, setReading] = useState<{ listen: boolean }>()
  const [browsing, setBrowsing] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [noticed, setNoticed] = useState(false)
  const [certificates, showCertificates] = useState(false)
  const hasSignature = !!doc.readOnly?.startsWith('Signature present')
  const [protecting, setProtecting] = useState(false)
  const fields = client.saveForm ? doc.fields : undefined
  const canCopy = doc.permissions?.copy !== false
  const [finding, setFinding] = useState(false)
  const findInput = useRef<HTMLInputElement>(null)
  const [printing, setPrinting] = useState(false)
  const [match, setMatch] = useState<Match>()
  const [jump, setJump] = useState(0)
  const [spot, setSpot] = useState<Spot | 'end'>()
  const [viewTurn, setViewTurn] = useState(0)
  const [back, setBack] = useState<number[]>([])
  const [offset, setOffset] = useState(0)
  const [all, setAll] = useState(false)
  const [history, setHistory] = useState([empty])
  const [saved, setSaved] = useState(empty)
  const [tool, setTool] = useState<'resize' | 'compress' | 'ocr' | 'redact' | 'crop' | 'number'>()
  const [ocrRunning, setRunning] = useState(false)
  const [highlight, setHighlight] = useState<Word>()
  const [analysis, setAnalysis] = useState<Analysis>()
  const [output, setOutput] = useState<Output>()
  const [savedId, setSavedId] = useState<number>()
  const [compare, setCompare] = useState(false)
  const showing = output && !compare
  const shownDoc = showing ? { ...doc, id: output.id, bytes: output.bytes } : doc
  const reader = useMemo(
    () => new Reader(client, { ...shownDoc, reader: !showing && doc.reader }),
    [client, shownDoc.id],
  )
  useEffect(() => () => reader.close(), [reader])
  useEffect(() => setBack([]), [reader])
  const { known, measured } = usePageSizes(reader)
  // A file that nobody has looked at for a minute gives its memory back.
  useEffect(() => {
    if (active) return
    const timer = setInterval(() => reader.rest(), 60_000)
    return () => clearInterval(timer)
  }, [active, reader])
  const bookmarks = useBookmarks({
    client,
    id: doc.id,
    reader,
    first: place?.bookmarks,
    secret: !!doc.permissions,
    notify,
  })
  const redaction = useRedaction()
  const crop = useCrop()
  const [numbers, showNumbers] = useState<Numbers>()
  // Black boxes are work in progress until a copy without the content is saved.
  const covering = tool === 'redact' && redaction.items.length > 0 && !output
  const resetOutput = () => {
    setHighlight(undefined)
    if (output) client.sizes?.discard(output.id)
    setOutput(undefined)
    setCompare(false)
  }
  const closeTool = async () => {
    if (output && savedId !== output.id && !(await confirmDiscard('Discard this result?')))
      return false
    if (covering && !(await confirmDiscard('Remove the black boxes? Nothing is redacted yet.')))
      return false
    resetOutput()
    redaction.reset()
    crop.reset()
    showNumbers(undefined)
    setTool(undefined)
    return true
  }
  const openTool = (next: NonNullable<typeof tool>) => {
    if (window.innerWidth < 1100) setPanel(undefined)
    if (next === 'compress' && !analysis) {
      void job('Analyzing PDF', async () => {
        setAnalysis(await client.sizes!.analyze(doc.id))
        setTool('compress')
      })
    } else setTool(next)
  }
  const prepare = (task: Task, smaller = false) => {
    void job('Preparing copy', async () => {
      const result = await client.sizes!.prepare(
        doc.id,
        plan,
        task,
        setBusy,
        smaller ? output?.id : undefined,
      )
      setOutput(result)
      setCompare(false)
    })
  }
  const redact = () => {
    void job('Reading pages', async () => {
      const result = await client.redact!.run(
        doc.id,
        plan,
        redaction.payload(),
        redaction.all,
        setBusy,
      )
      setOutput(result)
      setCompare(false)
    })
  }
  const plan = history[history.length - 1]
  const stage = useRef<HTMLDivElement>(null)
  const box = useStage(stage)
  const strip = useBox()
  const first = Math.max(0, Math.floor(offset / step) - 1)
  const end = Math.min(doc.pages, Math.ceil((offset + strip.height) / step) + 1)
  const updatePage = (n: number) => {
    const next = Math.max(1, Math.min(doc.pages, Math.round(n)))
    if (next !== page) setHighlight(undefined)
    setPage(next)
  }
  const travel = useRef<AbortController>(undefined)
  const go = (n: number, to?: Spot | 'end') => {
    travel.current?.abort()
    updatePage(n)
    setSpot(to)
    if (to && to !== 'end') measured(n, to.size)
    setJump((k) => k + 1)
  }
  // Go on where people stopped the last time, and remember where they are now.
  const noted = useRef(place?.page ?? 1)
  useEffect(() => {
    if (place && place.page > 1) go(place.page)
  }, [])
  useEffect(() => {
    const write = () => {
      if (!place || !client.library || noted.current === page) return
      noted.current = page
      void client.library.page(doc.id, page).catch(() => {})
    }
    leave.current = write
    const timer = setTimeout(write, 700)
    return () => clearTimeout(timer)
  }, [page])
  const draft = useFormDraft(fields ?? undefined, (n) => {
    if (n !== page) go(n)
  })
  const marks = useMarks(go)
  const marking = marks.active || marks.items.length > 0
  const review = useReview(client, doc.id, go)
  const reviewing = review.active || review.has || review.dirty
  // The engine rewrites pages for these, so they need a file it may change.
  const editable = !doc.readOnly && !doc.repaired && !doc.image
  const canReview = !!client.saveReview && editable
  const canMark = !!client.saveMarks && editable
  const printId = review.has ? review.printId : marks.has ? marks.printId : draft.printId
  const hasChanges = draft.values.size > 0
  const canPrint =
    !!client.print &&
    ((!fields &&
      !doc.permissions &&
      (!review.has || (!review.dirty && printId !== undefined)) &&
      (!marks.has || (!marks.dirty && printId !== undefined))) ||
      !!doc.permissions?.print ||
      (!!fields && !draft.dirty && (!hasChanges || draft.printId !== undefined)))
  const whyNotPrint = canPrint
    ? undefined
    : review.dirty
      ? 'Save the reviewed copy before printing'
      : marks.dirty
        ? 'Save a filled copy to print your changes'
        : draft.dirty
          ? 'Save a fillable copy to print your changes'
          : doc.permissions && !doc.permissions.print
            ? 'This document does not allow printing'
            : 'Reopen the saved copy to print'
  const savedReader = useMemo(
    () => (printId !== undefined ? new Reader(client, { id: printId, bytes: 0 }) : undefined),
    [client, printId],
  )
  useEffect(() => () => savedReader?.close(), [savedReader])
  const navigate = async (target: number | string, dest?: unknown) => {
    if (typeof target === 'number') {
      travel.current?.abort()
      const control = new AbortController()
      travel.current = control
      const to = dest ? await reader.locate(target, dest, control.signal).catch(() => null) : null
      if (control.signal.aborted) return
      setBack((list) => [...list.slice(-49), page])
      go(target, to || undefined)
    } else if (client.visit) {
      void job('', () => client.visit!(doc.id, target))
    }
  }
  const closeFind = () => {
    setFinding(false)
    setMatch(undefined)
  }
  const find = () => {
    setBrowsing(false)
    setFinding(true)
    findInput.current?.select()
  }

  const turns = (n: number) => ((showing ? 0 : angle(plan, n)) + viewTurn) % 4
  const geometry = useGeometry(
    box,
    doc.pages,
    view,
    known,
    turns,
    JSON.stringify([plan, viewTurn, showing]),
  )
  const land = () => {
    if (!spot) return undefined
    if (spot === 'end') return 1
    // The place was measured on the page before any turn made in the app.
    return [spot.y, spot.x, 1 - spot.y, 1 - spot.x][turns(page)]
  }
  const { scroll, layout, shown, keep } = useReadingPosition({
    stage,
    box,
    geometry,
    view,
    mode: viewed,
    page,
    jump,
    land,
    change: updatePage,
  })
  const zoom = geometry.scale(page) / actual
  const look = (next: Partial<View>) => {
    setView((old) => ({ ...old, ...next }))
    setViewed((count) => count + 1)
  }
  const zoomTo = (value: number, at?: Hold) => {
    keep(at)
    setView((old) => ({ ...old, fit: undefined, zoom: clampZoom(value) }))
  }
  const turnView = () => {
    setViewTurn((viewTurn + 1) % 4)
    look({})
  }
  const row = geometry.row(page)
  const turn = (direction: 1 | -1, land?: 'end') => {
    const next = row + direction
    if (next >= 0 && next < geometry.rows) go(geometry.first(next), land)
  }
  useGestures(stage, {
    paged: view.paged,
    zoom,
    zoomTo,
    turn: (direction) => turn(direction, direction < 0 ? 'end' : undefined),
  })

  const [comparing, setComparing] = useState(false)
  const compareWith = async () => {
    if (!(await settle('read'))) return
    closeFind()
    setComparing(true)
  }
  const away = !!reading || comparing
  const read = async (listen = false) => {
    if (!(await settle('read'))) return
    closeFind()
    setReading({ listen })
  }
  const showFull = (on: boolean) => {
    setMenu(false)
    setFull(on)
    if (on) setBrowsing(false)
    // Without the window's help the page still gets all the space there is.
    void client.fullScreen?.set(on).catch(() => {})
  }
  // The window can also leave full screen without us, from its own controls.
  useEffect(() => {
    if (!full) return
    let entered = false
    const check = () =>
      void client.fullScreen
        ?.active()
        .then((on) => {
          if (on) entered = true
          else if (entered) setFull(false)
        })
        .catch(() => {})
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [full, client])
  const quit = useRef(() => {})
  quit.current = () => {
    if (full) void client.fullScreen?.set(false).catch(() => {})
  }
  useEffect(() => () => quit.current(), [])

  const dirty =
    review.dirty ||
    marks.dirty ||
    draft.dirty ||
    plan !== saved ||
    (!!output && savedId !== output.id) ||
    covering
  useEffect(() => onDirty(dirty), [dirty, onDirty])

  const mode: Mode =
    browsing || tool || rotating
      ? 'tools'
      : review.active
        ? 'comment'
        : marks.active || draft.active
          ? 'fill'
          : 'read'
  // One saved copy holds comments or filled-in marks, never both. Say so
  // before letting go of either.
  const release = async (keeping?: 'comments' | 'marks') => {
    const comments = keeping !== 'comments' && (review.has || review.dirty)
    const filled = keeping !== 'marks' && (marks.has || marks.dirty)
    if (comments || filled) {
      const what = comments ? 'comments' : 'filled-in marks'
      const question =
        review.dirty || marks.dirty
          ? 'Your ' + what + ' are not saved. Discard them and continue?'
          : 'Your ' + what + ' are in the copy you saved. Continue here without them?'
      if (!(await confirmDiscard(question))) return false
    }
    if (keeping !== 'comments') review.reset()
    if (keeping !== 'marks') marks.reset()
    return true
  }
  /** Leave the current mode, once people agree to let go of what they made. */
  const settle = async (next: Mode) => {
    if (ocrRunning || (tool && !(await closeTool()))) return false
    if (next === 'comment' && !(await release('comments'))) return false
    if (next === 'fill' && !fields && !(await release('marks'))) return false
    if (next === 'pages' && !(await release())) return false
    if (marks.active) marks.close()
    if (review.active) review.done()
    if (draft.active) draft.stop()
    setBrowsing(false)
    setRotating(false)
    setMenu(false)
    return true
  }
  const locked = hasSignature
    ? 'This document is signed. Editing would break the signature.'
    : fields
      ? 'This is a fillable form. Use Fill & Sign to complete it.'
      : doc.permissions
        ? 'This document is protected against changes.'
        : doc.readOnly
          ? 'This document is read only.'
          : doc.repaired
            ? 'This file was damaged. Save a copy and open that one to edit it.'
            : undefined
  const blockedModes: Partial<Record<Mode, string>> = {
    comment: canReview ? undefined : locked,
    fill: canMark || fields ? undefined : locked,
    pages: doc.readOnly ? locked : undefined,
  }
  const hiddenModes: Mode[] = []
  if (!client.saveReview) hiddenModes.push('comment')
  if (!client.saveMarks && !fields) hiddenModes.push('fill')
  if (!organize) hiddenModes.push('pages')
  const enter = async (next: Mode, start?: OrganizerMode) => {
    const why = blockedModes[next]
    if (why) {
      notify(why)
      return
    }
    if (next === 'tools') {
      if (review.active) review.done()
      if (marks.active) marks.close()
      if (draft.active) draft.stop()
      if (finding) closeFind()
      setMenu(false)
      setRotating(false)
      setBrowsing(!browsing)
      return
    }
    if (next === mode || !(await settle(next))) return
    if (next === 'comment') {
      review.start()
      if (window.innerWidth >= 1100 && panel !== 'comments') {
        before.current = { panel }
        setPanel('comments')
      }
    }
    if (next === 'fill' && fields) draft.start()
    else if (next === 'fill') {
      if (window.innerWidth < 1000) setPanel(undefined)
      marks.start()
    }
    if (next === 'pages') organize!(plan, plan !== saved, page, start)
  }
  // Comments opened along with the mode. Close them with it as well.
  const before = useRef<{ panel?: Panel }>(undefined)
  const openPanel = (next?: Panel) => {
    before.current = undefined
    setPanel(next)
    if (next === 'comments') review.load()
  }
  useEffect(() => {
    if (review.active || !before.current) return
    setPanel(before.current.panel)
    before.current = undefined
  }, [review.active])
  useEffect(() => {
    if (!request) return
    requested()
    void enter(request)
  }, [request])
  // Run something from the Tools page.
  const use = async (action: () => void, needsClean = true) => {
    if (tool && !(await closeTool())) return
    if (needsClean && !(await release())) return
    setBrowsing(false)
    action()
  }

  useEffect(() => {
    const el = strip.ref.current
    if (!el || panel !== 'thumbs') return
    const top = (page - 1) * step
    if (top < el.scrollTop || top + step > el.scrollTop + el.clientHeight) el.scrollTop = top
  }, [page, panel, full, strip.ref])
  function rotate(delta: number) {
    if (output || ocrRunning || doc.readOnly || marking || reviewing) return
    const changes = { ...plan.overrides }
    let base = plan.all
    if (all) {
      base = (base + delta) % 4
      for (const k of Object.keys(changes)) changes[+k] = (changes[+k] + delta) % 4
    } else {
      changes[page] = (angle(plan, page) + delta) % 4
      if (changes[page] === base) delete changes[page]
    }
    const next = base || Object.keys(changes).length ? { all: base, overrides: changes } : empty
    setHistory((h) => [...h.slice(-49), next])
  }
  const undo = () =>
    !ocrRunning && !output && setHistory((h) => (h.length > 1 ? h.slice(0, -1) : h))
  const saveCurrent = () =>
    review.has
      ? save(
          plan,
          (id) => {
            review.markSaved(id)
            setSaved(plan)
          },
          { kind: 'review', review: review.payload() },
        )
      : marks.has
        ? save(
            plan,
            (id) => {
              marks.markSaved(id)
              setSaved(plan)
            },
            { kind: 'marks', marks: marks.payload() },
          )
        : fields
          ? save(empty, draft.markSaved, {
              kind: 'form',
              changes: Object.fromEntries(draft.values),
            })
          : save(
              plan,
              () => {
                marks.markSaved()
                review.markSaved()
                setSaved(plan)
                setSavedId(output?.id)
              },
              { kind: 'copy', resultId: output?.id },
            )
  useLayoutEffect(() => {
    saveDraft.current = (doc.readOnly && !fields) || ocrRunning || covering ? null : saveCurrent
    return () => {
      saveDraft.current = null
    }
  })
  const exportCopy = () => {
    if (fields || (!doc.readOnly && (!tool || output))) void saveCurrent()
  }

  const clicked = useRef<Element>(undefined)
  useEffect(() => {
    const note = (e: Event) => {
      const button = (e.target as Element).closest?.('button')
      clicked.current = e.type === 'pointerdown' ? (button ?? undefined) : undefined
    }
    const tab = (e: KeyboardEvent) => e.key === 'Tab' && note(e)
    window.addEventListener('pointerdown', note, true)
    window.addEventListener('keydown', tab, true)
    return () => {
      window.removeEventListener('pointerdown', note, true)
      window.removeEventListener('keydown', tab, true)
    }
  }, [])
  // Keys that move the page. The stage handles them even when a button has
  // the focus, so they work from the moment a document opens.
  function travelKey(e: KeyboardEvent) {
    const el = stage.current!
    const target = e.target as HTMLElement
    if (browsing || target.closest('aside, dialog, [role=dialog], .sizePanel')) return false
    // A button that was clicked keeps the focus. Space presses it again only for
    // people who came to it with the keyboard.
    const control = target.closest('button, a, summary, [tabindex="0"]:not(.stage)')
    const button = control && control !== clicked.current
    const over = el.scrollWidth > el.clientWidth + 1
    const fits = geometry.rowHeight(row) <= el.clientHeight - 20
    const move = (direction: 1 | -1, by: number) => {
      const edge =
        direction > 0 ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : el.scrollTop <= 1
      if (view.paged && edge) turn(direction, direction < 0 ? 'end' : undefined)
      else el.scrollBy({ top: direction * by })
    }
    const most = el.clientHeight * 0.9
    if (e.key === 'ArrowDown') move(1, 80)
    else if (e.key === 'ArrowUp') move(-1, 80)
    else if (e.key === ' ' && !button) {
      const direction = e.shiftKey ? -1 : 1
      if (fits) turn(direction)
      else move(direction, most)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const direction = e.key === 'ArrowLeft' ? -1 : 1
      if (over) el.scrollBy({ left: direction * 80 })
      else turn(direction)
    } else return false
    return true
  }
  function escape() {
    if (menu) setMenu(false)
    else if (finding) closeFind()
    else if (marks.active && (marks.tool || marks.current || marks.editing !== undefined))
      return false
    else if (full) showFull(false)
    else if (browsing) setBrowsing(false)
    else if (rotating) setRotating(false)
    else if (review.active) review.done()
    else if (draft.active) draft.stop()
    else return false
    return true
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        certificates ||
        blocked ||
        away ||
        protecting ||
        printing ||
        review.dialog ||
        marks.dialog ||
        e.defaultPrevented
      )
        return
      const typing =
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      const command = e.metaKey || e.ctrlKey
      const letter = e.key.toLowerCase()
      // Leaving a form field comes before leaving the form.
      const inField = typing && !!(e.target as HTMLElement).closest('.formLayer, .renaming')
      if (e.key === 'Escape' && !inField && escape()) {
        e.preventDefault()
        return
      }
      if (marks.key(e)) return
      if (
        review.active &&
        command &&
        letter === 'z' &&
        e.target instanceof HTMLInputElement &&
        e.target.type === 'checkbox'
      ) {
        e.preventDefault()
        review.undo()
        return
      }
      if (command && !e.altKey) {
        const zooms: Record<string, () => void> = {
          '=': () => zoomTo(nextZoom(zoom, 1)),
          '+': () => zoomTo(nextZoom(zoom, 1)),
          '-': () => zoomTo(nextZoom(zoom, -1)),
          '0': () => look({ fit: 'page' }),
          '1': () => zoomTo(1),
          '2': () => look({ fit: 'width' }),
        }
        if (Object.hasOwn(zooms, e.key)) {
          e.preventDefault()
          zooms[e.key]()
          return
        }
        if (letter === 'f') {
          e.preventDefault()
          if (canCopy) find()
          return
        }
        if (letter === 'd' && bookmarks.on) {
          e.preventDefault()
          void bookmarks.toggle(page)
          return
        }
        if (letter === 'p') {
          e.preventDefault()
          if (canPrint && !ocrRunning) setPrinting(true)
          return
        }
      }
      if (
        (fields || ((marking || reviewing) && letter === 's')) &&
        command &&
        ['s', 'z'].includes(letter)
      ) {
        e.preventDefault()
        if (letter === 's') exportCopy()
        else draft.undo()
        return
      }
      if (typing) return
      if (command) {
        if (letter === 's') {
          e.preventDefault()
          exportCopy()
        }
        if (letter === 'z') {
          e.preventDefault()
          if (tool === 'redact') redaction.undo()
          else if (reviewing) review.undo()
          else if (marking) marks.undo()
          else undo()
        }
      } else if (!e.altKey) {
        if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault()
          go(e.key === 'Home' ? 1 : doc.pages)
        } else if (e.key === 'PageUp' || e.key === 'PageDown') {
          e.preventDefault()
          turn(e.key === 'PageUp' ? -1 : 1)
        } else if (letter === 'r') turnView()
        else if (travelKey(e)) e.preventDefault()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  const groups: ToolGroup[] = [
    {
      title: 'Read and mark up',
      tools: [
        client.saveReview && {
          id: 'comment',
          name: 'Highlight and comment',
          note: 'Highlight, underline, draw, add notes',
          also: 'review annotate strike markup',
          icon: Highlighter,
          why: blockedModes.comment,
          run: () => void enter('comment'),
        },
        (client.saveMarks || fields) && {
          id: 'fill',
          name: 'Fill in and sign',
          note: 'Type, tick, date and add your signature',
          also: 'form signature initials text',
          icon: Signature,
          why: blockedModes.fill,
          run: () => void enter('fill'),
        },
        canCopy && {
          id: 'reader',
          name: 'Reader mode',
          note: 'Large, calm text without page layout',
          also: 'reflow focus font size text only',
          icon: BookOpenText,
          run: () => void read(),
        },
        canCopy && {
          id: 'listen',
          name: 'Read aloud',
          note: 'Listen to the document from this page',
          also: 'speech voice speak audio hear',
          icon: AudioLines,
          why: canSpeak() ? undefined : 'This system can’t read aloud.',
          run: () => void read(true),
        },
        canCopy && {
          id: 'versions',
          name: 'Compare files',
          note: 'See what changed between two versions',
          also: 'difference diff revision changes',
          icon: GitCompareArrows,
          run: () => void compareWith(),
        },
        canCopy && {
          id: 'find',
          name: 'Search',
          note: 'Find words in this document',
          icon: Search,
          run: find,
        },
        client.saveMarks &&
          !fields && {
            id: 'stamp',
            name: 'Stamp',
            note: 'Approved, Draft, Confidential or your own words',
            also: 'mark label date paid rejected',
            icon: Stamp,
            why: blockedModes.fill,
            run: () => void enter('fill').then(() => marks.choose('Stamp')),
          },
        client.print && {
          id: 'print',
          name: 'Print document',
          note: 'Choose pages, paper and scale',
          icon: Printer,
          why: whyNotPrint,
          run: () => {
            setBrowsing(false)
            setPrinting(true)
          },
        },
      ],
    },
    {
      title: 'Pages',
      tools: [
        organize && {
          id: 'organize',
          name: 'Organize pages',
          note: 'Reorder, delete, copy or add pages',
          also: 'merge combine move remove',
          icon: LayoutGrid,
          why: blockedModes.pages,
          run: () => void enter('pages'),
        },
        {
          id: 'rotate',
          name: 'Rotate pages',
          note: 'Turn pages and save them that way',
          icon: RotateCw,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => setRotating(true)),
        },
        client.sizes && {
          id: 'crop',
          name: 'Crop pages',
          note: 'Trim margins or keep part of a page',
          also: 'cut edges white space',
          icon: Crop,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => openTool('crop')),
        },
        client.sizes && {
          id: 'number',
          name: 'Page numbers',
          note: 'Add a number to every page',
          also: 'pagination footer header count',
          icon: Hash,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => openTool('number')),
        },
        organize && {
          id: 'extract',
          name: 'Extract pages',
          note: 'Save some of the pages as a new PDF',
          icon: FileOutput,
          why: blockedModes.pages,
          run: () => void enter('pages', 'extract'),
        },
        organize && {
          id: 'split',
          name: 'Split',
          note: 'Make several smaller PDFs',
          icon: Scissors,
          why: blockedModes.pages,
          run: () => void enter('pages', 'split'),
        },
      ],
    },
    {
      title: 'Shrink and convert',
      tools: [
        client.sizes && {
          id: 'compress',
          name: 'Compress',
          note: 'Make the file smaller to send',
          also: 'reduce size optimize',
          icon: Minimize2,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => openTool('compress')),
        },
        client.sizes && {
          id: 'resize',
          name: 'Resize',
          note: 'Change the paper size of every page',
          also: 'a4 letter scale',
          icon: Scaling,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => openTool('resize')),
        },
        client.ocr && {
          id: 'ocr',
          name: 'OCR',
          note: 'Make scans searchable',
          also: 'text recognition recognize',
          icon: ScanText,
          why: doc.readOnly ? locked : undefined,
          run: () => void use(() => openTool('ocr')),
        },
        organize && {
          id: 'images',
          name: 'Pages to images',
          note: 'Save pages as PNG or JPG',
          also: 'convert picture jpeg',
          icon: Image,
          why: blockedModes.pages,
          run: () => void enter('pages', 'images'),
        },
      ],
    },
    {
      title: 'Sign and protect',
      tools: [
        client.signatures &&
          !doc.permissions &&
          !doc.image && {
            id: 'signatures',
            name: hasSignature ? 'Verify signatures' : 'Digital signatures',
            note: hasSignature
              ? 'Check who signed and what changed'
              : 'Sign with a digital ID or check signatures',
            also: 'certificate id sign',
            icon: FileBadge,
            run: () => void use(() => showCertificates(true)),
          },
        client.redact && {
          id: 'redact',
          name: 'Redact',
          note: 'Remove names, numbers or pictures for good',
          also: 'black out hide censor delete private anonymize',
          icon: EyeOff,
          why: editable ? undefined : (locked ?? 'Save this as a PDF first.'),
          run: () => void use(() => openTool('redact')),
        },
        client.passwords &&
          !doc.permissions && {
            id: 'protect',
            name: 'Protect',
            note: 'Save a copy that needs a password',
            also: 'password encrypt lock',
            icon: ShieldCheck,
            why: doc.readOnly ? locked : undefined,
            run: () => void use(() => setProtecting(true)),
          },
        client.passwords &&
          doc.permissions?.lockable && {
            id: 'lock',
            name: 'Lock document',
            note: 'Close it and forget the password',
            icon: LockKeyhole,
            run: lockDocument,
          },
      ],
    },
  ]
    .map(({ title, tools }) => ({ title, tools: tools.filter((tool) => !!tool) as Tool[] }))
    .filter(({ tools }) => tools.length)

  const saveName = review.has
    ? review.flatten
      ? 'flattened'
      : 'reviewed'
    : marks.has
      ? 'filled'
      : fields
        ? 'fillable'
        : ''
  const status = marking
    ? marks.items.length +
      (marks.items.length === 1 ? ' mark' : ' marks') +
      (marks.dirty ? ' · Unsaved' : marks.has ? ' · Copy saved' : '')
    : review.dirty || (plan !== saved && !fields)
      ? 'Unsaved'
      : review.has
        ? 'Copy saved'
        : ''
  // Pick colors and place text on the page as it will be saved.
  const plain = marking || reviewing || draft.active || hasChanges || !!tool || !!output || rotating
  const shade = plain ? 'original' : paper
  const docked = !full && !browsing && (review.active || marks.active)
  const rail = [
    { id: 'contents', name: 'Contents', icon: TableOfContents },
    { id: 'thumbs', name: 'Page thumbnails', icon: GalleryVertical },
    ...(bookmarks.on ? [{ id: 'bookmarks', name: 'Bookmarks', icon: Bookmark } as const] : []),
    ...(client.comments && editable
      ? [{ id: 'comments', name: 'Comments', icon: MessageSquareText } as const]
      : []),
  ] as { id: Panel; name: string; icon: LucideIcon }[]
  const side = full ? undefined : panel

  return (
    <>
      {!full && (
        <header className="editorHeader readerHeader" inert={away}>
          <div className="docTitle">
            {alone && (
              <button className="homeButton" aria-label="Home" title="Home" onClick={home}>
                <Kite logo />
              </button>
            )}
            <div className="filename">
              <strong title={doc.name}>{doc.name}</strong>
              {status ? (
                <small className="markStatus">{status}</small>
              ) : (
                <small>
                  {doc.pages} {doc.pages === 1 ? 'page' : 'pages'} · {size(doc.bytes)}
                </small>
              )}
            </div>
            {dirty && alone && <span className="unsavedDot" title="Not saved yet" />}
            {alone && (
              <button
                className="icon closeFile"
                aria-label="Close document"
                title="Close"
                disabled={ocrRunning}
                onClick={close}
              >
                <X />
              </button>
            )}
          </div>
          <ModeSwitch
            mode={mode}
            pick={(next) => void enter(next)}
            hidden={hiddenModes}
            blocked={blockedModes}
            disabled={ocrRunning}
          />
          <div className="headerTools">
            {canCopy && (
              <button
                className="icon"
                title="Find in document"
                aria-label="Find"
                aria-pressed={finding}
                onClick={() => (finding ? closeFind() : find())}
              >
                <Search />
              </button>
            )}
            {(canPrint || ((fields || marking || reviewing) && client.print)) && (
              <button
                className="icon"
                title={whyNotPrint ?? 'Print'}
                aria-label="Print"
                disabled={ocrRunning || !canPrint}
                onClick={() => setPrinting(true)}
              >
                <Printer />
              </button>
            )}
            {utilities}
            {(fields || !doc.readOnly) && (
              <button
                className={dirty ? 'primary' : 'primary quiet'}
                disabled={!!tool && !output}
                onClick={exportCopy}
              >
                {output && !saveName ? (
                  'Save result as…'
                ) : (
                  <>Save {saveName ? <span className="saveKind">{saveName}</span> : 'a'} copy</>
                )}
              </button>
            )}
          </div>
        </header>
      )}
      {certificates && (
        <Certificates
          client={client}
          doc={doc}
          canSign={
            !doc.readOnly &&
            !doc.repaired &&
            !marking &&
            !reviewing &&
            plan === empty &&
            !tool &&
            !output
          }
          close={() => showCertificates(false)}
        />
      )}
      {protecting && (
        <PasswordDialog
          mode="protect"
          name={doc.name}
          close={() => setProtecting(false)}
          submit={(password) => {
            setProtecting(false)
            void save(plan, () => setSaved(plan), { kind: 'protected', password })
          }}
        />
      )}
      {review.dialog && <CommentDialog draft={review} entry={review.dialog} />}
      {marks.dialog === 'Stamp' && (
        <StampDialog close={() => marks.open(undefined)} choose={marks.ready} />
      )}
      {marks.dialog && marks.dialog !== 'Stamp' && (
        <SignatureDialog
          initials={marks.dialog === 'Initials'}
          close={() => marks.open(undefined)}
          choose={marks.ready}
        />
      )}
      {printing && (
        <PrintDialog
          client={client}
          allowHideAnnotations={!doc.readOnly && !fields && !doc.image}
          reader={savedReader ?? reader}
          page={page}
          pages={doc.pages}
          id={doc.id}
          turn={(n) => (showing || savedReader ? 0 : angle(plan, n))}
          close={() => setPrinting(false)}
        />
      )}
      {comparing && (
        <CompareFiles
          {...{ client, reader, doc, page, others }}
          unsaved={dirty}
          busy={blocked}
          close={(n) => {
            setComparing(false)
            go(n)
          }}
        />
      )}
      {reading && (
        <ReaderMode
          {...{ page, active, paper, setPaper }}
          key={shownDoc.id}
          reader={reader}
          name={doc.name}
          pages={doc.pages}
          listen={reading.listen}
          note={updatePage}
          close={(n) => {
            setReading(undefined)
            go(n)
          }}
          recognize={
            !doc.readOnly && client.ocr
              ? () => {
                  setReading(undefined)
                  void use(() => openTool('ocr'))
                }
              : undefined
          }
        />
      )}
      <main className={'workspace readingWorkspace' + (full ? ' fullView' : '')} inert={away}>
        {!full && (
          <div className="rail" role="group" aria-label="Side panels">
            {rail.map(({ id, name, icon: Icon }) => {
              const count = id === 'comments' ? review.rows.length : 0
              return (
                <button
                  key={id}
                  className="icon"
                  aria-label={count ? name + ', ' + count : name}
                  title={name}
                  aria-pressed={panel === id}
                  onClick={() => openPanel(panel === id ? undefined : id)}
                >
                  <Icon />
                  {count > 0 && <small aria-hidden>{count}</small>}
                </button>
              )
            })}
          </div>
        )}
        {side === 'comments' && (
          <CommentPanel
            draft={review}
            editable={canReview && !tool && !output && !marking}
            close={() => openPanel()}
          />
        )}
        {side === 'bookmarks' && (
          <BookmarkPanel bookmarks={bookmarks} page={page} go={(n) => void navigate(n)} />
        )}
        {side === 'contents' && (
          <aside className="contentsPanel" aria-label="Contents">
            <h2>Contents</h2>
            <Outline reader={reader} go={navigate} />
          </aside>
        )}
        <aside hidden={side !== 'thumbs'} aria-label="Page thumbnails">
          <h2>Pages</h2>
          <div
            ref={strip.ref}
            className="strip"
            onScroll={(e) => setOffset(e.currentTarget.scrollTop)}
          >
            <div style={{ height: doc.pages * step, position: 'relative' }}>
              {active &&
                side === 'thumbs' &&
                box.width > 0 &&
                Array.from({ length: Math.max(0, end - first) }, (_, i) => {
                  const n = first + i + 1,
                    rotation = turns(n)
                  return (
                    <button
                      key={shownDoc.id + '-' + n}
                      className="thumb"
                      aria-label={'Page ' + n}
                      aria-current={page === n ? 'page' : undefined}
                      style={{ top: (n - 1) * step }}
                      onClick={() => go(n)}
                    >
                      <span className="paper">
                        <Sheet
                          {...{ client, doc: shownDoc, n, turns: rotation, reader }}
                          width={112}
                          height={118}
                          thumbnail
                        />
                      </span>
                      <span>
                        {n}
                        {rotation !== 0 && <small> · {rotation * 90}°</small>}
                      </span>
                    </button>
                  )
                })}
            </div>
          </div>
        </aside>
        <div className="work">
          {doc.readOnly && !fields && !full && !noticed && (
            <div className="readNotice">
              <BookOpen />
              <span>
                Read only ·{' '}
                {hasSignature
                  ? 'This document is signed. Editing would break the signature.'
                  : doc.readOnly}
                {!canCopy && ' · Copying disabled'}
                {doc.permissions && !canPrint && ' · Printing disabled'}
              </span>
              {hasSignature && client.signatures && !doc.permissions && (
                <button className="toolBtn" onClick={() => showCertificates(true)}>
                  Verify signatures
                </button>
              )}
              {doc.permissions?.lockable && client.passwords && (
                <button
                  className="toolBtn"
                  title="Lock this PDF and clear the password"
                  onClick={lockDocument}
                >
                  Lock now
                </button>
              )}
              <button
                className="icon"
                aria-label="Hide this message"
                onClick={() => setNoticed(true)}
              >
                <X />
              </button>
            </div>
          )}
          {!full && fields && (
            <FormBar draft={draft} partial={!!doc.readOnly?.includes('some fields')} />
          )}
          {docked && review.active && <ReviewContext draft={review} />}
          {docked && marks.active && <MarkContext draft={marks} />}
          {!full && (ocrRunning || output) && (
            <div className="resultBar">
              {ocrRunning ? (
                <strong className="ocrActive">
                  <ScanText /> OCR in progress
                </strong>
              ) : (
                <div className="scope compare" role="group" aria-label="Compare">
                  <button aria-pressed={compare} onClick={() => setCompare(true)}>
                    Original
                  </button>
                  <button aria-pressed={!compare} onClick={() => setCompare(false)}>
                    Result
                  </button>
                </div>
              )}
            </div>
          )}
          {!full && rotating && (
            <div className="rotationBar">
              <strong>Rotate pages</strong>
              <div className="scope">
                <button aria-pressed={!all} onClick={() => setAll(false)}>
                  This page
                </button>
                <button aria-pressed={all} onClick={() => setAll(true)}>
                  All pages
                </button>
              </div>
              <button
                className="icon"
                aria-label="Rotate left"
                title="Rotate left"
                onClick={() => rotate(3)}
              >
                <RotateCcw />
              </button>
              <button
                className="icon"
                aria-label="Rotate right"
                title="Rotate right"
                onClick={() => rotate(1)}
              >
                <RotateCw />
              </button>
              <span className="divider" />
              <button
                className="icon"
                aria-label="Undo"
                title="Undo"
                disabled={history.length <= 1}
                onClick={undo}
              >
                <Undo2 />
              </button>
              <button
                className="reset"
                disabled={plan === empty}
                onClick={() => setHistory((h) => [...h.slice(-49), empty])}
              >
                Reset
              </button>
              <button
                className="icon"
                aria-label="Close rotation controls"
                onClick={() => setRotating(false)}
              >
                <X />
              </button>
            </div>
          )}
          <div
            className={
              'stageArea' +
              (docked ? ' docked' : '') +
              (rotating && !all && view.columns > 1 ? ' pickPage' : '')
            }
            inert={browsing}
          >
            {finding && (
              <FindBar
                input={findInput}
                reader={reader}
                narrow={box.width < 720}
                remarks={client.comments && editable ? review.rows : []}
                loadRemarks={() => client.comments && editable && review.load()}
                openRemark={(id) => {
                  const row = review.rows.find((r) => r.id === id)
                  openPanel('comments')
                  if (row) review.focus(row)
                }}
                bookmarks={bookmarks.list}
                visit={(n, dest) => void navigate(n, dest)}
                tools={groups}
                page={page}
                pages={doc.pages}
                select={(m) => {
                  setMatch(m)
                  if (m) go(m.page)
                }}
                close={closeFind}
                ocr={
                  !doc.readOnly && client.ocr && !tool && !marking && !reviewing
                    ? () => {
                        closeFind()
                        void use(() => openTool('ocr'))
                      }
                    : undefined
                }
              />
            )}
            {docked && review.active && <ReviewDock draft={review} />}
            {docked && marks.active && <MarkDock draft={marks} />}
            <div
              ref={stage}
              className="stage"
              data-paper={shade}
              onScroll={scroll}
              role="region"
              aria-label="Document pages"
              tabIndex={0}
            >
              <div className="pageTrack" style={{ height: layout.height, width: layout.width }}>
                {(active ? shown : []).map(({ n, x, y, width, height }) => (
                  <div
                    key={shownDoc.id + '-' + n}
                    data-page={n}
                    className={page === n ? 'mat pageSlot' : 'pageSlot'}
                    style={{ left: x, top: y, width, height }}
                    // With pages side by side, the last one touched is the current one.
                    onPointerDown={() => view.columns > 1 && n !== page && updatePage(n)}
                  >
                    <Sheet
                      {...{ client, doc: shownDoc, reader, n, match, navigate, measured }}
                      {...{ width, height }}
                      review={reviewing || panel === 'comments' ? review : undefined}
                      marks={canMark && marking ? marks : undefined}
                      draft={fields ? draft : undefined}
                      turns={turns(n)}
                      highlight={showing && n === page && !viewTurn ? highlight : undefined}
                      scale={geometry.scale}
                      shown={shown.length}
                      night={shade === 'night'}
                      over={
                        showing ? undefined : tool === 'redact' ? (
                          <RedactLayer draft={redaction} n={n} turns={turns(n)} />
                        ) : tool === 'crop' ? (
                          <CropLayer draft={crop} n={n} turns={turns(n)} />
                        ) : undefined
                      }
                      front={
                        tool === 'number' && !output && !viewTurn ? (
                          <NumberLayer numbers={numbers} n={n} scale={geometry.scale(n)} />
                        ) : undefined
                      }
                    />
                    {bookmarks.has(n) && <span className="ribbon" title="Bookmarked" />}
                  </div>
                ))}
              </div>
            </div>
            <ViewBar
              {...{ page, pages: doc.pages, go, turn, view, zoom, look, zoomTo, turnView }}
              {...{ paper, setPaper, plain }}
              last={{ start: row === 0, end: row === geometry.rows - 1 }}
              back={
                back.length
                  ? () => {
                      go(back[back.length - 1])
                      setBack(back.slice(0, -1))
                    }
                  : undefined
              }
              open={menu}
              setOpen={setMenu}
              enterFull={() => showFull(true)}
              exitFull={full ? () => showFull(false) : undefined}
            >
              {fields && <NextField draft={draft} />}
              {canCopy && mode === 'read' && !full && (
                <>
                  <span className="divider" />
                  <button
                    className="toolBtn readerButton"
                    title="Reader mode"
                    onClick={() => void read()}
                  >
                    <BookOpenText />
                    Reader
                  </button>
                </>
              )}
            </ViewBar>
          </div>
          {browsing && <ToolsPage groups={groups} />}
        </div>
        <div className="toolPanel" hidden={full || browsing}>
          {tool === 'redact' ? (
            <RedactPanel
              {...{ reader, page, pages: doc.pages, go, output }}
              draft={redaction}
              apply={redact}
              saved={!!output && savedId === output.id}
              save={exportCopy}
              reset={resetOutput}
              close={() => void closeTool()}
            />
          ) : tool === 'crop' ? (
            <CropPanel
              {...{ reader, page, pages: doc.pages, output, prepare }}
              draft={crop}
              size={known.sizes.get(page)}
              turns={turns(page)}
              redact={
                client.redact && editable
                  ? () => void closeTool().then((done) => done && openTool('redact'))
                  : undefined
              }
              saved={!!output && savedId === output.id}
              save={exportCopy}
              reset={resetOutput}
              close={() => void closeTool()}
            />
          ) : tool === 'number' ? (
            <NumberPanel
              {...{ page, pages: doc.pages, output, prepare }}
              preview={showNumbers}
              saved={!!output && savedId === output.id}
              save={exportCopy}
              reset={resetOutput}
              close={() => void closeTool()}
            />
          ) : tool === 'ocr' && client.ocr ? (
            <OcrPanel
              {...{ doc, plan, job, page, go, output }}
              tools={client.ocr}
              cancel={() => client.cancel()}
              running={ocrRunning}
              setRunning={setRunning}
              close={() => void closeTool()}
              onResult={setOutput}
              save={exportCopy}
              saved={!!output && savedId === output.id}
              highlight={(word) => {
                setCompare(false)
                setHighlight(word)
              }}
            />
          ) : (
            tool && (
              <SizePanel
                key={tool}
                original={doc.bytes}
                analysis={tool === 'compress' ? analysis : undefined}
                output={output}
                close={() => void closeTool()}
                reset={resetOutput}
                prepare={prepare}
                save={exportCopy}
                saved={!!output && savedId === output.id}
              />
            )
          )}
        </div>
      </main>
    </>
  )
}
