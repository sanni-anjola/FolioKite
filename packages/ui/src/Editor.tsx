import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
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
  MessagesSquare,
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
import { FormBar, FormLayer, FormPanel, NextField, useFormDraft } from './Forms'
import { markCount, useMarks, MarkLayer, MarkPanel } from './FillSign'
import { SignatureDialog } from './SignatureDialog'
import { StampDialog } from './StampDialog'
import { CropLayer, CropPanel, useCrop } from './Crop'
import { NumberLayer, NumberPanel, type Numbers } from './Numbers'
import { RedactLayer, RedactPanel, useRedaction } from './Redact'
import { useReview, CommentDialog, CommentPanel, ReviewLayer } from './Review'
import { useGestures } from './gestures'
import { Kite } from './Landscape'
import { hint, letters, mac, mod } from './keys'
import { ModeSwitch, ToolsButton, type Destination, type Mode } from './Modes'
import type { Arranging, OrganizerMode } from './Organizer'
import { changesIn, SaveList, type Change, type Drafts, type Step, type StepTool } from './Changes'
import { AllTools, PanelHead, ToolsPanel, type Tool, type ToolGroup } from './ToolsPanel'
import { past, type Past } from './past'
import { ViewBar } from './ViewBar'
import { ReaderMode } from './ReaderMode'
import { CompareFiles, type Others } from './CompareFiles'
import { canSpeak } from './speech'
import './editor.css'
import type { Changes, FormChanges, FormPage } from '@foliokite/client'

type Source = { client: Client; doc: DocumentInfo }
type Props = Source & {
  utilities: ReactNode
  organize?: (from: Arranging) => void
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
      | { kind: 'copy'; changes: Changes; resultId?: number }
      | { kind: 'protected'; changes: Changes; password: string }
      | { kind: 'form'; changes: FormChanges },
  ) => Promise<boolean>
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  setBusy: (stage: string) => void
  notify: (text: string) => void
  /** A mode picked while the page organizer was open. */
  request?: Destination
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
type Panel = 'contents' | 'thumbs' | 'bookmarks'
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
  /** The comments without the tools to add more. */
  const [listing, setListing] = useState(false)
  const toolSearch = useRef<HTMLInputElement>(null)
  const [sought, seek] = useState(0)
  const pageInput = useRef<HTMLInputElement>(null)
  const [learned, setLearned] = useState(false)
  /** People know the keys now, so stop telling them. */
  const learn = () => {
    if (learned) return
    localStorage.keysSeen = 'yes'
    setLearned(true)
  }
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
  const [plan, setPlan] = useState(empty)
  const [history, setHistory] = useState<Past<Rotation>[]>([])
  const [saved, setSaved] = useState(empty)
  const [tool, setTool] = useState<StepTool>()
  const [ocrRunning, setRunning] = useState(false)
  const [highlight, setHighlight] = useState<Word>()
  const [analysis, setAnalysis] = useState<Analysis & { id: number }>()
  const [output, setOutput] = useState<Output>()
  /** What tools did so far. The next one starts from the last file. */
  const [steps, setSteps] = useState<Step[]>([])
  /** Comments and marks that went into the file for the tool that is open. */
  const [baked, setBaked] = useState<Step>()
  /** The last file that a saved copy was made of. */
  const [savedTop, setSavedTop] = useState(doc.id)
  const [printable, setPrintable] = useState<number>()
  /** The one saved copy that is still open for printing. */
  const printCopy = useRef<number>(undefined)
  const [saving, setSaving] = useState(false)
  const saveSpot = useRef<HTMLDivElement>(null)
  const working = baked ?? steps.at(-1) ?? { id: doc.id, bytes: doc.bytes, depth: 0 }
  const top = output?.id ?? working.id
  const [compare, setCompare] = useState(false)
  const showing = output && !compare
  const { id: shownId, bytes: shownBytes } = showing ? output : working
  const shownDoc = { ...doc, id: shownId, bytes: shownBytes }
  const reader = useMemo(() => new Reader(client, shownDoc), [client, shownId])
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
    redaction.freeze(false)
    setCompare(false)
  }
  const turnTo = (next: Rotation) => {
    const before = past(plan)
    setHistory((h) => [...h.slice(-49), before])
    setPlan(next)
  }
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
  const review = useReview(client, doc.id, working.id, go)
  const reviewing = review.active || review.has || review.dirty
  // The engine rewrites pages for these, so they need a file it may change.
  const editable = !doc.readOnly && !doc.repaired && !doc.image
  const canReview = !!client.steps && editable
  const canMark = !!client.steps && editable

  // Comments and marks stay editable on top of the file. A tool can only work
  // on what is in the file, so they go into it first and come back out when
  // people undo the tool or leave it without a result.
  const drafted = review.has || marks.has
  const changes = (): Changes => ({
    marks: marks.has ? marks.payload() : [],
    review: review.has ? review.payload() : undefined,
  })
  const giveBack = (drafts: Drafts) => {
    review.restore(drafts.review)
    marks.restore(drafts.marks)
    // A later save, or the page organizer, closes the copy from before.
    setPrintable(drafts.printable === printCopy.current ? drafts.printable : undefined)
  }
  const bake = async (): Promise<Step | undefined> => {
    if (baked || !drafted) return baked
    const file = await client.steps!.apply(doc.id, changes(), setBusy)
    const step: Step = {
      id: file.id,
      bytes: file.bytes,
      depth: working.depth + 1,
      drafts: { review: review.state(), marks: marks.state(), printable },
    }
    giveBack({})
    setBaked(step)
    return step
  }
  /** Comments on pages without a black box, which people can keep. */
  const elsewhere = useMemo(() => {
    if (tool !== 'redact') return []
    const boxed = new Set(redaction.items.map((v) => v.page))
    return review.rows.filter((r) => !boxed.has(r.page))
  }, [tool, redaction.items, review.rows])
  useEffect(() => {
    if (tool === 'redact') review.load()
  }, [tool])
  /** The tool that is open, as the step it becomes once people move on. */
  const pending: Step | undefined =
    output && tool
      ? {
          id: output.id,
          bytes: output.bytes,
          depth: working.depth + 1,
          tool,
          silenced:
            tool === 'redact' && review.rows.length > (redaction.comments ? elsewhere.length : 0),
          drafts: {
            ...baked?.drafts,
            turns: plan === empty ? undefined : { plan, history, saved },
          },
        }
      : baked
  const taken = pending ? [...steps, pending] : steps
  const rows: Change[] = fields
    ? []
    : [
        ...taken.flatMap(({ drafts, tool, silenced }, at) =>
          changesIn(at, {
            comments: drafts.review?.items.length ?? 0,
            marks: drafts.marks ? markCount(drafts.marks) : 0,
            turned: !!drafts.turns,
            tool,
            silenced,
          }),
        ),
        ...changesIn(taken.length, {
          comments: review.items.length,
          marks: marks.has ? marks.payload().length : 0,
          turned: plan !== empty && !output,
        }),
      ]
  const dirty =
    draft.dirty ||
    covering ||
    (rows.length > 0 && (review.dirty || marks.dirty || plan !== saved || top !== savedTop))
  const forgetTool = () => {
    redaction.reset()
    crop.reset()
    showNumbers(undefined)
    setHighlight(undefined)
    setCompare(false)
    setOutput(undefined)
    setBaked(undefined)
    setTool(undefined)
  }
  /** Close the tool. What it did stays and goes into the next copy. */
  const closeTool = async () => {
    if (covering && !(await confirmDiscard('Remove the black boxes? Nothing is redacted yet.')))
      return false
    try {
      if (output) await client.steps!.keep(doc.id, output.id)
      else if (baked) await client.steps!.back(doc.id, baked.depth - 1)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
      return false
    }
    // Whatever comes next has to see the file as it is now.
    flushSync(() => {
      if (output && pending) {
        setSteps(taken)
        setPlan(empty)
        setHistory([])
        setSaved(empty)
      } else if (baked) giveBack(baked.drafts)
      forgetTool()
    })
    return true
  }
  /** Take one change back. Tools build on each other, so later ones go too. */
  const takeBack = async (change: Change) => {
    const { part, at } = change
    const step = taken[at]
    if (!step) {
      if (part === 'comments') review.clear()
      else if (part === 'marks') marks.removeAll()
      else turnTo(empty)
      return
    }
    const lost = rows.filter((r) => r.at > at || (r.at === at && r.part === 'tool' && r !== change))
    if (
      lost.length &&
      !(await confirmDiscard(
        'This also undoes what came after it: ' +
          lost.map((r) => r.text.toLowerCase()).join(', ') +
          '.',
      ))
    )
      return
    try {
      await client.steps!.back(doc.id, taken[at - 1]?.depth ?? 0)
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e))
      return
    }
    const { turns } = step.drafts
    flushSync(() => {
      setSteps(steps.slice(0, at))
      forgetTool()
      setPlan(turns?.plan ?? empty)
      setHistory(turns?.history ?? [])
      setSaved(turns?.saved ?? empty)
      giveBack(step.drafts)
    })
    if (part !== 'tool') void fresh.current.takeBack({ ...change, at })
  }
  const openTool = (next: StepTool) => {
    if (next === 'compress' && analysis?.id !== working.id) {
      void job('Analyzing PDF', async () => {
        setAnalysis({ ...(await client.sizes!.analyze(doc.id)), id: working.id })
        setTool('compress')
      })
    } else if (next === 'redact' && drafted) {
      // Words that people typed have to be found and removed as well.
      void job('Adding your changes', async () => {
        await bake()
        setTool('redact')
      })
    } else setTool(next)
  }
  const prepare = (task: Task, smaller = false) => {
    void job('Preparing copy', async () => {
      await bake()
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
      redaction.freeze(true)
      try {
        await bake()
        const result = await client.redact!.run(
          doc.id,
          plan,
          redaction.payload(),
          redaction.all,
          redaction.comments,
          setBusy,
        )
        setOutput(result)
        setCompare(false)
      } catch (e) {
        redaction.freeze(false)
        throw e
      }
    })
  }

  const printId = fields ? draft.printId : drafted ? printable : undefined
  const hasChanges = draft.values.size > 0
  // Black boxes hide nothing yet, and paper can't be taken back.
  const canPrint =
    !!client.print &&
    !covering &&
    ((!fields && !doc.permissions && (!drafted || (!dirty && printId !== undefined))) ||
      !!doc.permissions?.print ||
      (!!fields && !draft.dirty && (!hasChanges || draft.printId !== undefined)))
  const whyNotPrint = canPrint
    ? undefined
    : covering
      ? 'Choose Redact first. Until then, the black boxes hide nothing on paper.'
      : draft.dirty
        ? 'Save a fillable copy to print your changes'
        : drafted && dirty
          ? 'Save a copy to print your changes'
          : doc.permissions && !doc.permissions.print
            ? 'This document does not allow printing'
            : 'Reopen the saved copy to print'
  const print = () => {
    if (ocrRunning) return
    if (!canPrint) {
      if (client.print) notify(whyNotPrint!)
      return
    }
    // What comes out is the result of the tool, so show that and not the pages
    // from before.
    setCompare(false)
    setPrinting(true)
  }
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
    if (next < 0 || next >= geometry.rows) return false
    go(geometry.first(next), land)
    return true
  }
  // Past the right edge of a large page comes the left edge of the next one.
  const arrive = useRef<1 | -1>(undefined)
  useLayoutEffect(() => {
    const el = stage.current
    if (el && arrive.current) el.scrollLeft = arrive.current > 0 ? 0 : el.scrollWidth
    arrive.current = undefined
  }, [jump])
  useGestures(stage, {
    paged: view.paged,
    zoom,
    zoomTo,
    turn: (direction) => turn(direction, direction < 0 ? 'end' : undefined),
  })

  const [comparing, setComparing] = useState(false)
  const showComments = () => {
    review.load()
    setBrowsing(false)
    setListing(true)
  }
  const compareWith = async () => {
    if (!(await settle())) return
    closeFind()
    setComparing(true)
  }
  const away = !!reading || comparing
  const read = async (listen = false) => {
    if (!(await settle())) return
    closeFind()
    setReading({ listen })
  }
  const showFull = (on: boolean) => {
    setMenu(false)
    setFull(on)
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

  useEffect(() => onDirty(dirty), [dirty, onDirty])

  const mode: Mode =
    browsing || tool || rotating
      ? 'tools'
      : review.active
        ? 'comment'
        : marks.active || draft.active
          ? 'fill'
          : 'read'
  /** Whether the tool that is open could go, or there was none. */
  const freed = async () => !ocrRunning && (!tool || (await closeTool()))
  /** Leave the current mode. The list of tools can stay beside the page. */
  const leaveMode = (inTools = false) => {
    if (marks.active) marks.close()
    if (review.active) review.done()
    if (draft.active) draft.stop()
    if (!inTools) setBrowsing(false)
    setListing(false)
    setRotating(false)
    setMenu(false)
  }
  const settle = async () => {
    if (!(await freed())) return false
    leaveMode()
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
  if (!client.steps) hiddenModes.push('comment')
  if (!client.steps && !fields) hiddenModes.push('fill')
  if (!organize) hiddenModes.push('pages')
  const enter = async (next: Mode, start?: OrganizerMode) => {
    const why = blockedModes[next]
    if (why) {
      notify(why)
      return
    }
    if (next === 'tools') return showTools()
    if (next === mode || !(await settle())) return
    fresh.current.begin(next, start)
  }
  const begin = (next: Mode, start?: OrganizerMode) => {
    if (next === 'comment') review.start()
    if (next === 'fill' && fields) draft.start()
    else if (next === 'fill') marks.start()
    if (next !== 'pages') return
    // The organizer closes files that were added, and with them the saved copy.
    printCopy.current = undefined
    const from: Arranging = { plan, dirty, page, start, version: working.id }
    if (!drafted) {
      organize!(from)
      return
    }
    void job('Adding your changes', async () => {
      const step = (await bake())!
      const resume = async () => {
        await client.steps!.back(doc.id, step.depth - 1)
        setBaked(undefined)
        giveBack(step.drafts)
      }
      organize!({ ...from, version: step.id, resume })
    })
  }
  // Functions that wait for an answer go on with the state after it.
  const fresh = useRef({ begin, openTool, takeBack })
  fresh.current = { begin, openTool, takeBack }
  /** List the tools beside the page, leaving whatever was open there. */
  const showTools = async (type = false) => {
    if (!(await freed())) return
    leaveMode(true)
    setBrowsing(true)
    if (type) seek((n) => n + 1)
  }
  const inTools = browsing || rotating || !!tool
  const toggleTools = () => (browsing ? setBrowsing(false) : void showTools())
  // The page keeps the keyboard unless people ask to type the name of a tool.
  useEffect(() => {
    if (!sought) return
    toolSearch.current?.focus()
    toolSearch.current?.select()
  }, [sought])

  // The right side holds what people are doing, one thing at a time.
  const beside = tool
    ? 'tool'
    : browsing
      ? 'tools'
      : listing
        ? 'comments'
        : rotating
          ? 'rotate'
          : review.active
            ? 'comments'
            : marks.active
              ? 'marks'
              : draft.active
                ? 'form'
                : undefined
  // A small window has no room for both sides. The left one makes way and
  // comes back afterwards, unless people opened it again themselves.
  const before = useRef<Panel>(undefined)
  const openPanel = (next?: Panel) => {
    before.current = undefined
    setPanel(next)
  }
  useLayoutEffect(() => {
    if (beside && panel && window.innerWidth < 1100) {
      before.current = panel
      setPanel(undefined)
    } else if (!beside && before.current) {
      setPanel(before.current)
      before.current = undefined
    }
  }, [!beside])
  useEffect(() => {
    if (!request) return
    requested()
    void (request === 'search' ? showTools(true) : enter(request))
  }, [request])
  /** Run something from the list of tools. A dialog leaves the list open. */
  const use = async (action: () => void, dialog = false) => {
    if (!(await freed())) return
    // Together with the action, so that nothing opens on the left in between.
    leaveMode(dialog)
    action()
  }

  // The file can have changed while the last tool closed.
  const start = (next: StepTool) => void use(() => fresh.current.openTool(next))

  useEffect(() => {
    const el = strip.ref.current
    if (!el || panel !== 'thumbs') return
    const top = (page - 1) * step
    if (top < el.scrollTop || top + step > el.scrollTop + el.clientHeight) el.scrollTop = top
  }, [page, panel, full, strip.ref])
  function rotate(delta: number) {
    if (output || ocrRunning || doc.readOnly) return
    const changes = { ...plan.overrides }
    let base = plan.all
    if (all) {
      base = (base + delta) % 4
      for (const k of Object.keys(changes)) changes[+k] = (changes[+k] + delta) % 4
    } else {
      changes[page] = (angle(plan, page) + delta) % 4
      if (changes[page] === base) delete changes[page]
    }
    turnTo(base || Object.keys(changes).length ? { all: base, overrides: changes } : empty)
  }
  const undo = () => {
    const last = history.at(-1)
    if (ocrRunning || output || !last) return
    setPlan(last.was)
    setHistory(history.slice(0, -1))
  }
  const [lastDraft] = [
    { at: review.changedAt, undo: review.undo },
    { at: marks.changedAt, undo: marks.undo },
    { at: history.at(-1)?.at, undo },
  ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  const lastStep = rows.findLast((r) => r.part === 'tool')
  /** Take back the last thing people did, whatever it was and wherever they are now. */
  const undoLast = () => {
    if (tool) {
      if (output) resetOutput()
      else if (tool === 'redact') redaction.undo()
      return
    }
    if (lastDraft.at) lastDraft.undo()
    else if (lastStep) void takeBack(lastStep)
  }
  const noteSaved = (id?: number) => {
    review.markSaved()
    marks.markSaved()
    setSaved(plan)
    setSavedTop(top)
    setPrintable(id)
    if (id !== undefined) printCopy.current = id
  }
  const saveCurrent = () =>
    fields
      ? save(empty, draft.markSaved, { kind: 'form', changes: Object.fromEntries(draft.values) })
      : save(plan, noteSaved, { kind: 'copy', changes: changes(), resultId: output?.id })
  useLayoutEffect(() => {
    saveDraft.current = (doc.readOnly && !fields) || ocrRunning || covering ? null : saveCurrent
    return () => {
      saveDraft.current = null
    }
  })
  const exportCopy = () => {
    if (fields || (!doc.readOnly && (!tool || output))) void saveCurrent()
  }

  // Undoing the last change takes the list away, so the keyboard goes on.
  useLayoutEffect(() => {
    if (!saving || rows.length) return
    setSaving(false)
    saveSpot.current?.querySelector('button')?.focus()
  }, [saving, !rows.length])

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
    if (target.closest('dialog, [role=dialog]')) return false
    // A button that was clicked keeps the focus. Space presses it again only for
    // people who came to it with the keyboard.
    const control = target.closest('button, a, summary, input, [tabindex="0"]:not(.stage)')
    const button = control && control !== clicked.current
    const sideways = e.key === 'ArrowLeft' || e.key === 'ArrowRight'
    // Left and right turn the page from everywhere. The other keys scroll a
    // panel when that is where people are.
    if (!sideways && button && control.closest('aside, .sizePanel')) return false
    // The layout knows. The element is a step behind while a panel opens.
    const over = layout.width > box.width + 1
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
    } else if (sideways) {
      const direction = e.key === 'ArrowLeft' ? -1 : 1
      const edge =
        direction > 0 ? el.scrollLeft + el.clientWidth >= el.scrollWidth - 2 : el.scrollLeft <= 1
      if (over && !edge) el.scrollBy({ left: direction * 80 })
      // Holding the key down stops at the edge of a page that is zoomed in.
      else if (!over) turn(direction)
      else if (!e.repeat && turn(direction)) arrive.current = direction
    } else return false
    return true
  }
  /** One letter for each of the things people do most. */
  function letterKey(e: KeyboardEvent) {
    const key = e.key.toLowerCase()
    if (!letters.on || e.repeat || e.shiftKey) return false
    if (key === 'r') {
      turnView()
      return true
    }
    if (key === 'g') {
      pageInput.current?.focus()
      return true
    }
    if (full || tool || rotating || ocrRunning) return false
    const mark = ({ h: 'highlight', u: 'underline', n: 'note', d: 'ink' } as const)[key]
    if (mark && !hiddenModes.includes('comment')) {
      void enter('comment').then(() => canReview && review.choose(mark))
    } else if (key === 's' && !hiddenModes.includes('fill')) void enter('fill')
    else if (key === 'm' && canCopy) void read()
    else if (key === 't') toggleTools()
    else return false
    return true
  }
  function escape() {
    if (saving) {
      setSaving(false)
      saveSpot.current?.querySelector('button')?.focus()
    } else if (menu) setMenu(false)
    else if (finding) closeFind()
    else if (marks.active && (marks.tool || marks.current || marks.editing !== undefined))
      return false
    else if (full) showFull(false)
    else if (tool) {
      if (ocrRunning) return false
      const field = document.activeElement
      if (field instanceof HTMLInputElement && field.closest('.sizePanel')) field.blur()
      else void closeTool()
    } else if (browsing) setBrowsing(false)
    else if (listing) setListing(false)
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
      const tick = e.target instanceof HTMLInputElement && e.target.type === 'checkbox'
      const typing =
        (e.target instanceof HTMLInputElement && !(tick && !e.target.closest('.formLayer'))) ||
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
        // On a Mac, Control K deletes the rest of a line in a text field.
        if (letter === 'k' && (mac ? e.metaKey : e.ctrlKey)) {
          e.preventDefault()
          if (full) showFull(false)
          void showTools(true)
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
          print()
          return
        }
      }
      if ((fields || (drafted && letter === 's')) && command && ['s', 'z'].includes(letter)) {
        e.preventDefault()
        if (letter === 's') exportCopy()
        else draft.undo()
        return
      }
      if (typing || (saving && !command)) return
      if (command) {
        if (letter === 's') {
          e.preventDefault()
          exportCopy()
        }
        if (letter === 'z') {
          e.preventDefault()
          undoLast()
        }
      } else if (!e.altKey) {
        if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault()
          go(e.key === 'Home' ? 1 : doc.pages)
        } else if (e.key === 'PageUp' || e.key === 'PageDown') {
          e.preventDefault()
          turn(e.key === 'PageUp' ? -1 : 1)
        } else if (travelKey(e)) {
          e.preventDefault()
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') learn()
        } else if (letterKey(e)) e.preventDefault()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  const quick = letters.on
  const groups: ToolGroup[] = [
    {
      title: 'Read and mark up',
      tools: [
        client.steps && {
          id: 'comment',
          name: 'Highlight and comment',
          note: 'Highlight, underline, draw, add notes',
          also: 'review annotate strike markup',
          icon: Highlighter,
          key: quick ? 'H' : undefined,
          short: 'Highlight',
          why: blockedModes.comment,
          run: () => void enter('comment'),
        },
        (client.steps || fields) && {
          id: 'fill',
          name: 'Fill in and sign',
          note: 'Type, tick, date and add your signature',
          also: 'form signature initials text',
          icon: Signature,
          key: quick ? 'S' : undefined,
          short: 'Sign',
          why: blockedModes.fill,
          run: () => void enter('fill'),
        },
        client.comments &&
          editable && {
            id: 'comments',
            name: 'Show comments',
            note: 'Read every comment and go to its page',
            also: 'list notes review annotations',
            icon: MessagesSquare,
            run: showComments,
          },
        canCopy && {
          id: 'reader',
          name: 'Reader mode',
          note: 'Large, calm text without page layout',
          also: 'reflow focus font size text only',
          icon: BookOpenText,
          key: quick ? 'M' : undefined,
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
          key: mod + ' F',
          run: find,
        },
        client.steps &&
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
          key: mod + ' P',
          why: whyNotPrint,
          run: print,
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
          run: () => start('crop'),
        },
        client.sizes && {
          id: 'number',
          name: 'Page numbers',
          note: 'Add a number to every page',
          also: 'pagination footer header count',
          icon: Hash,
          why: doc.readOnly ? locked : undefined,
          run: () => start('number'),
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
          run: () => start('compress'),
        },
        client.sizes && {
          id: 'resize',
          name: 'Resize',
          note: 'Change the paper size of every page',
          also: 'a4 letter scale',
          icon: Scaling,
          why: doc.readOnly ? locked : undefined,
          run: () => start('resize'),
        },
        client.ocr && {
          id: 'ocr',
          name: 'OCR',
          note: 'Make scans searchable',
          also: 'text recognition recognize',
          icon: ScanText,
          why: doc.readOnly ? locked : undefined,
          run: () => start('ocr'),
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
            run: () => void use(() => showCertificates(true), true),
          },
        client.redact && {
          id: 'redact',
          name: 'Redact',
          note: 'Remove names, numbers or pictures for good',
          also: 'black out hide censor delete private anonymize',
          icon: EyeOff,
          why: editable ? undefined : (locked ?? 'Save this as a PDF first.'),
          run: () => start('redact'),
        },
        client.passwords &&
          !doc.permissions && {
            id: 'protect',
            name: 'Protect',
            note: 'Save a copy that needs a password',
            also: 'password encrypt lock',
            icon: ShieldCheck,
            why: doc.readOnly ? locked : undefined,
            run: () => void use(() => setProtecting(true), true),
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

  const status = rows.length ? (dirty ? 'Unsaved' : 'Copy saved') : ''
  // Pick colors and place text on the page as it will be saved.
  const plain = marking || reviewing || draft.active || hasChanges || !!tool || !!output || rotating
  const shade = plain ? 'original' : paper
  const rail = [
    { id: 'contents', name: 'Contents', icon: TableOfContents },
    { id: 'thumbs', name: 'Page thumbnails', icon: GalleryVertical },
    ...(bookmarks.on ? [{ id: 'bookmarks', name: 'Bookmarks', icon: Bookmark } as const] : []),
  ] as { id: Panel; name: string; icon: LucideIcon }[]
  const side = full ? undefined : panel
  const hinting =
    !learned && !localStorage.keysSeen && mode === 'read' && doc.pages > 1 && !finding && !full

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
            // The tools stand beside the page, so people are still reading it.
            mode={mode === 'tools' ? 'read' : mode}
            comments={review.rows.length}
            pick={(next) => void enter(next)}
            hidden={hiddenModes}
            blocked={blockedModes}
            disabled={ocrRunning}
          />
          <div className="headerTools">
            {canCopy && (
              <button
                className="icon"
                title={hint('Find in document', mod + ' F')}
                aria-label="Find"
                aria-pressed={finding}
                onClick={() => (finding ? closeFind() : find())}
              >
                <Search />
              </button>
            )}
            {(canPrint || ((fields || drafted || covering) && client.print)) && (
              <button
                className="icon"
                title={whyNotPrint ?? hint('Print', mod + ' P')}
                aria-label="Print"
                disabled={ocrRunning || !canPrint}
                onClick={print}
              >
                <Printer />
              </button>
            )}
            {utilities}
            <ToolsButton open={inTools} disabled={ocrRunning} toggle={toggleTools} />
            {(fields || !doc.readOnly) && (
              <div className="saveSpot" ref={saveSpot}>
                <button
                  className={dirty ? 'primary' : 'primary quiet'}
                  disabled={!!tool && !output}
                  title={tool && !output ? 'Apply or close the tool first' : undefined}
                  {...(rows.length > 0 && { 'aria-haspopup': 'dialog', 'aria-expanded': saving })}
                  onClick={rows.length ? () => setSaving(!saving) : exportCopy}
                >
                  {fields ? (
                    <>
                      Save <span className="saveKind">fillable</span> copy
                    </>
                  ) : rows.length && dirty ? (
                    <>
                      Save {rows.length}
                      <span className="saveKind">{rows.length === 1 ? ' change' : ' changes'}</span>
                    </>
                  ) : (
                    'Save a copy'
                  )}
                </button>
                {saving && rows.length > 0 && (
                  <SaveList
                    name={doc.name}
                    changes={rows}
                    saved={!dirty}
                    anchor={saveSpot}
                    undo={(change) => void takeBack(change)}
                    save={() => {
                      setSaving(false)
                      exportCopy()
                    }}
                    close={() => setSaving(false)}
                  />
                )}
              </div>
            )}
          </div>
        </header>
      )}
      {certificates && (
        <Certificates
          client={client}
          doc={doc}
          canSign={!doc.readOnly && !doc.repaired && !rows.length && !tool}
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
            void save(plan, noteSaved, { kind: 'protected', changes: changes(), password })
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
                  start('ocr')
                }
              : undefined
          }
        />
      )}
      <main className={'workspace readingWorkspace' + (full ? ' fullView' : '')} inert={away}>
        {!full && (
          <div className="rail" role="group" aria-label="Side panels">
            {rail.map(({ id, name, icon: Icon }) => (
              <button
                key={id}
                className="icon"
                aria-label={name}
                title={name}
                aria-pressed={panel === id}
                onClick={() => openPanel(panel === id ? undefined : id)}
              >
                <Icon />
              </button>
            ))}
          </div>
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
          {!full && (ocrRunning || output) && (
            <div className="resultBar">
              {ocrRunning ? (
                <strong className="ocrActive">
                  <ScanText /> OCR in progress
                </strong>
              ) : (
                <div className="scope compare" role="group" aria-label="Compare">
                  <button aria-pressed={compare} onClick={() => setCompare(true)}>
                    Before
                  </button>
                  <button aria-pressed={!compare} onClick={() => setCompare(false)}>
                    After
                  </button>
                </div>
              )}
            </div>
          )}
          <div className={'stageArea' + (rotating && !all && view.columns > 1 ? ' pickPage' : '')}>
            {finding && (
              <FindBar
                input={findInput}
                reader={reader}
                narrow={box.width < 720}
                remarks={client.comments && editable ? review.rows : []}
                loadRemarks={() => client.comments && editable && review.load()}
                openRemark={(id) => {
                  const row = review.rows.find((r) => r.id === id)
                  if (!review.active) showComments()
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
                  !doc.readOnly && client.ocr && !tool
                    ? () => {
                        closeFind()
                        start('ocr')
                      }
                    : undefined
                }
              />
            )}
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
                      review={reviewing || listing ? review : undefined}
                      marks={canMark && marking ? marks : undefined}
                      draft={fields ? draft : undefined}
                      turns={turns(n)}
                      highlight={showing && n === page && !viewTurn ? highlight : undefined}
                      scale={geometry.scale}
                      shown={shown.length}
                      night={shade === 'night'}
                      over={
                        showing ? undefined : tool === 'redact' ? (
                          <RedactLayer draft={redaction} n={n} turns={turns(n)} fixed={!!output} />
                        ) : tool === 'crop' ? (
                          <CropLayer draft={crop} n={n} turns={turns(n)} fixed={!!output} />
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
            {hinting && (
              <div className="keyHint" role="status">
                Turn pages with
                <kbd>←</kbd>
                <kbd>→</kbd>
                <span>See every key with</span>
                <kbd>?</kbd>
                <button className="toolBtn" onClick={learn}>
                  Got it
                </button>
              </div>
            )}
            <ViewBar
              {...{ pageInput }}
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
              {canCopy && (mode === 'read' || beside === 'tools') && !full && (
                <>
                  <span className="divider" />
                  <button
                    className="toolBtn readerButton"
                    title={quick ? hint('Reader mode', 'M') : 'Reader mode'}
                    onClick={() => void read()}
                  >
                    <BookOpenText />
                    Reader
                  </button>
                </>
              )}
            </ViewBar>
          </div>
        </div>
        <div className="toolPanel" hidden={full}>
          <AllTools value={() => void showTools()}>{besidePage()}</AllTools>
        </div>
      </main>
    </>
  )

  function besidePage() {
    if (beside === 'tools')
      return <ToolsPanel groups={groups} input={toolSearch} close={() => setBrowsing(false)} />
    if (beside === 'comments')
      return (
        <CommentPanel
          draft={review}
          editable={canReview && !output}
          undo={lastDraft.at || lastStep ? undoLast : undefined}
          close={() => (listing ? setListing(false) : review.done())}
        />
      )
    if (beside === 'marks')
      return (
        <MarkPanel
          draft={marks}
          undo={lastDraft.at || lastStep ? undoLast : undefined}
          close={marks.close}
        />
      )
    if (beside === 'form') return <FormPanel draft={draft} close={draft.stop} />
    if (beside === 'rotate')
      return (
        <RotatePanel
          {...{ all, setAll, rotate }}
          undo={undoLast}
          single={doc.pages === 1}
          canUndo={!!(lastDraft.at || lastStep)}
          reset={plan === empty ? undefined : () => turnTo(empty)}
          close={() => setRotating(false)}
        />
      )
    return tool === 'redact' ? (
      <RedactPanel
        {...{ reader, page, pages: doc.pages, go, output }}
        others={elsewhere}
        remarks={review.rows}
        draft={redaction}
        apply={redact}
        saved={!!output && savedTop === output.id}
        save={exportCopy}
        next={() => void showTools(true)}
        reset={resetOutput}
        close={() => void closeTool()}
      />
    ) : tool === 'crop' ? (
      <CropPanel
        {...{ reader, page, pages: doc.pages, output, prepare }}
        draft={crop}
        size={known.sizes.get(page)}
        turns={turns(page)}
        redact={client.redact && editable ? () => start('redact') : undefined}
        saved={!!output && savedTop === output.id}
        save={exportCopy}
        next={() => void showTools(true)}
        reset={resetOutput}
        close={() => void closeTool()}
      />
    ) : tool === 'number' ? (
      <NumberPanel
        {...{ page, pages: doc.pages, output, prepare }}
        preview={showNumbers}
        saved={!!output && savedTop === output.id}
        save={exportCopy}
        next={() => void showTools(true)}
        reset={resetOutput}
        close={() => void closeTool()}
      />
    ) : tool === 'ocr' && client.ocr ? (
      <OcrPanel
        {...{ doc, plan, job, page, go, output }}
        before={bake}
        tools={client.ocr}
        cancel={() => client.cancel()}
        running={ocrRunning}
        setRunning={setRunning}
        close={() => void closeTool()}
        onResult={setOutput}
        save={exportCopy}
        next={() => void showTools(true)}
        saved={!!output && savedTop === output.id}
        highlight={(word) => {
          setCompare(false)
          setHighlight(word)
        }}
      />
    ) : (
      tool && (
        <SizePanel
          key={tool}
          original={working.bytes}
          analysis={tool === 'compress' ? analysis : undefined}
          output={output}
          close={() => void closeTool()}
          reset={resetOutput}
          prepare={prepare}
          save={exportCopy}
          next={() => void showTools(true)}
          saved={!!output && savedTop === output.id}
        />
      )
    )
  }
}

function RotatePanel({
  all,
  setAll,
  rotate,
  undo,
  single,
  canUndo,
  reset,
  close,
}: {
  all: boolean
  setAll: (all: boolean) => void
  rotate: (delta: number) => void
  undo: () => void
  single: boolean
  canUndo: boolean
  reset?: () => void
  close: () => void
}) {
  return (
    <section className="sizePanel" aria-label="Rotate pages">
      <PanelHead title="Rotate pages" label="Close rotation controls" close={close} />
      <p>Turn pages and keep them that way in the copy you save.</p>
      {!single && (
        <div className="mode scope" role="group" aria-label="Pages to turn">
          <button aria-pressed={!all} onClick={() => setAll(false)}>
            This page
          </button>
          <button aria-pressed={all} onClick={() => setAll(true)}>
            All pages
          </button>
        </div>
      )}
      <div className="toolGrid two">
        <button onClick={() => rotate(3)}>
          <RotateCcw />
          Rotate left
        </button>
        <button onClick={() => rotate(1)}>
          <RotateCw />
          Rotate right
        </button>
      </div>
      <div className="kitRow">
        <button
          className="toolBtn"
          title={hint('Undo', mod + ' Z')}
          disabled={!canUndo}
          onClick={undo}
        >
          <Undo2 />
          Undo
        </button>
        <button className="toolBtn" disabled={!reset} onClick={reset}>
          Reset
        </button>
      </div>
    </section>
  )
}
