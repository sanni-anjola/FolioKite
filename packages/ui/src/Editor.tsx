import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  LayoutGrid,
  Minimize2,
  Scaling,
  ScanText,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  LoaderCircle,
  Maximize,
  Minus,
  PanelLeft,
  Plus,
  RotateCcw,
  RotateCw,
  Undo2,
} from 'lucide-react'
import {
  paint,
  type Client,
  type DocumentInfo,
  type Rotation,
  type Task,
  type Word,
  type Analysis,
  type Output,
} from '@foliokite/client'
import { confirmDiscard } from './confirm'
import { OcrPanel } from './OcrPanel'
import { SizePanel } from './SizePanel'
import { size } from './App'

type Source = { client: Client; doc: DocumentInfo }
type Props = Source & {
  utilities: ReactNode
  organize?: (plan: Rotation, dirty: boolean, page: number) => void
  close: () => void
  blocked: boolean
  onDirty: (value: boolean) => void
  save: (plan: Rotation, markSaved: () => void, resultId?: number) => void
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  setBusy: (stage: string) => void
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

export function Sheet({
  client,
  doc,
  n,
  turns,
  width,
  height,
  thumbnail = false,
  highlight,
}: Source & {
  n: number
  turns: number
  width: number
  height: number
  thumbnail?: boolean
  highlight?: Word
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState(0)
  const [error, setError] = useState('')
  useEffect(
    () => paint(client, doc.id, n, ref.current!, thumbnail, setRatio, setError),
    [client, doc.id, n, thumbnail],
  )
  const w = Math.min(turns % 2 ? height : width, (turns % 2 ? width : height) * (ratio || 1))
  const h = w / (ratio || 1)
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
      {ratio > 0 && highlight && (
        <span
          className="ocrMark"
          ref={(el) => {
            el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
export function Editor({
  client,
  doc,
  utilities,
  organize,
  close,
  save,
  onDirty,
  blocked,
  job,
  setBusy,
}: Props) {
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [rail, setRail] = useState(true)
  const [offset, setOffset] = useState(0)
  const [all, setAll] = useState(false)
  const [history, setHistory] = useState([empty])
  const [saved, setSaved] = useState(empty)
  const [tool, setTool] = useState<'resize' | 'compress' | 'ocr'>()
  const [ocrRunning, setRunning] = useState(false)
  const [highlight, setHighlight] = useState<Word>()
  const [analysis, setAnalysis] = useState<Analysis>()
  const [output, setOutput] = useState<Output>()
  const [savedId, setSavedId] = useState<number>()
  const [compare, setCompare] = useState(false)
  const showing = output && !compare
  const view = showing ? { ...doc, id: output.id, bytes: output.bytes } : doc
  const resetOutput = () => {
    setHighlight(undefined)
    if (output) client.sizes?.discard(output.id)
    setOutput(undefined)
    setCompare(false)
  }
  const toggle = async (next?: typeof tool) => {
    if (output && savedId !== output.id && !(await confirmDiscard('Discard this result?'))) return
    resetOutput()
    if (next === tool || !next) {
      setTool(undefined)
      return
    }
    if (window.innerWidth < 1000) setRail(false)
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
  const plan = history[history.length - 1]
  const stage = useBox(),
    strip = useBox()
  const first = Math.max(0, Math.floor(offset / step) - 1)
  const end = Math.min(doc.pages, Math.ceil((offset + strip.height) / step) + 1)
  const [input, setInput] = useState('1')
  const go = (n: number) => {
    const next = Math.max(1, Math.min(doc.pages, Math.round(n)))
    if (next !== page) setHighlight(undefined)
    setPage(next)
    setInput(String(next))
  }
  useEffect(() => {
    onDirty(plan !== saved || (!!output && savedId !== output.id))
  }, [plan, saved, output, savedId, onDirty])
  useEffect(() => {
    const el = strip.ref.current!
    const top = (page - 1) * step
    if (top < el.scrollTop || top + step > el.scrollTop + el.clientHeight) el.scrollTop = top
    stage.ref.current?.scrollTo(0, 0)
  }, [page, rail, strip.ref, stage.ref])
  function rotate(delta: number) {
    if (output || ocrRunning) return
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
  const exportCopy = () => {
    if (tool && !output) return
    save(
      plan,
      () => {
        setSaved(plan)
        setSavedId(output?.id)
      },
      output?.id,
    )
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (blocked || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)
        return
      if (e.metaKey || e.ctrlKey) {
        if (e.key.toLowerCase() === 's') {
          e.preventDefault()
          exportCopy()
        }
        if (e.key.toLowerCase() === 'z') {
          e.preventDefault()
          undo()
        }
      } else if (!e.altKey) {
        if (e.key === 'ArrowLeft') go(page - 1)
        if (e.key === 'ArrowRight') go(page + 1)
        if (e.key.toLowerCase() === 'r') rotate(e.shiftKey ? 3 : 1)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  return (
    <>
      <header className="editorHeader">
        <button
          className="icon"
          aria-label="Close document"
          title="Close document"
          disabled={ocrRunning}
          onClick={close}
        >
          <ArrowLeft />
        </button>
        <span className="divider" />
        <FileText className="fileIcon" />
        <div className="filename">
          <strong title={doc.name}>{doc.name}</strong>
          <small>
            {doc.pages} {doc.pages === 1 ? 'page' : 'pages'} · {size(doc.bytes)}
          </small>
        </div>
        {utilities}
        <button className="primary" disabled={!!tool && !output} onClick={exportCopy}>
          <Download />
          {output ? 'Save result as…' : 'Save a copy'}
        </button>
      </header>
      <div className="toolbar">
        <button
          className={'icon ' + (rail ? 'selected' : '')}
          title="Toggle thumbnails"
          aria-label="Toggle thumbnails"
          aria-pressed={rail}
          onClick={() => setRail(!rail)}
        >
          <PanelLeft />
        </button>
        <span className="divider" />
        {ocrRunning ? (
          <strong className="ocrActive">
            <ScanText /> OCR in progress
          </strong>
        ) : output ? (
          <div className="scope compare">
            <button aria-pressed={compare} onClick={() => setCompare(true)}>
              Original
            </button>
            <button aria-pressed={!compare} onClick={() => setCompare(false)}>
              Result
            </button>
          </div>
        ) : (
          <>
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
              title="Rotate left (Shift R)"
              onClick={() => rotate(3)}
            >
              <RotateCcw />
            </button>
            <button
              className="icon"
              aria-label="Rotate right"
              title="Rotate right (R)"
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
            {organize && (
              <button
                className="toolBtn organizerBtn"
                onClick={() => organize(plan, plan !== saved, page)}
              >
                <LayoutGrid />
                Organize
              </button>
            )}
            {client.sizes && (
              <>
                <span className="divider" />
                <button
                  className="toolBtn"
                  aria-pressed={tool === 'compress'}
                  onClick={() => toggle('compress')}
                >
                  <Minimize2 />
                  Compress
                </button>
                <button
                  className="toolBtn"
                  aria-pressed={tool === 'resize'}
                  onClick={() => toggle('resize')}
                >
                  <Scaling />
                  Resize
                </button>
                {client.ocr && (
                  <button
                    className="toolBtn ocrBtn"
                    aria-pressed={tool === 'ocr'}
                    title="Make scans searchable"
                    onClick={() => toggle('ocr')}
                  >
                    <ScanText />
                    OCR
                  </button>
                )}
              </>
            )}
          </>
        )}
        <span className="space" />
        <button
          className="icon"
          title="Zoom out"
          aria-label="Zoom out"
          disabled={zoom <= 0.5}
          onClick={() => setZoom(zoom - 0.25)}
        >
          <Minus />
        </button>
        <span className="percent">{Math.round(zoom * 100)}%</span>
        <button
          className="icon"
          title="Zoom in"
          aria-label="Zoom in"
          disabled={zoom >= 3}
          onClick={() => setZoom(zoom + 0.25)}
        >
          <Plus />
        </button>
        <button className="icon" title="Fit page" aria-label="Fit page" onClick={() => setZoom(1)}>
          <Maximize />
        </button>
      </div>
      <main className="workspace">
        <aside hidden={!rail}>
          <h2>
            Pages <span>{doc.pages}</span>
          </h2>
          <div
            ref={strip.ref}
            className="strip"
            onScroll={(e) => setOffset(e.currentTarget.scrollTop)}
          >
            <div style={{ height: doc.pages * step, position: 'relative' }}>
              {rail &&
                stage.width > 0 &&
                Array.from({ length: Math.max(0, end - first) }, (_, i) => {
                  const n = first + i + 1,
                    turns = showing ? 0 : angle(plan, n)
                  return (
                    <button
                      key={view.id + '-' + n}
                      className="thumb"
                      aria-label={'Page ' + n}
                      aria-current={page === n ? 'page' : undefined}
                      style={{ top: (n - 1) * step }}
                      onClick={() => go(n)}
                    >
                      <span className="paper">
                        <Sheet
                          {...{ client, doc: view, n, turns }}
                          width={98}
                          height={118}
                          thumbnail
                        />
                      </span>
                      <span>
                        {n}
                        {turns !== 0 && <small> · {turns * 90}°</small>}
                      </span>
                    </button>
                  )
                })}
            </div>
          </div>
        </aside>
        <div className="work">
          <div ref={stage.ref} className="stage">
            {stage.width > 0 && (
              <div className="mat">
                <Sheet
                  key={view.id + '-' + page}
                  {...{ client, doc: view }}
                  n={page}
                  turns={showing ? 0 : angle(plan, page)}
                  highlight={showing ? highlight : undefined}
                  width={(stage.width - 68) * zoom}
                  height={(stage.height - 64) * zoom}
                />
              </div>
            )}
          </div>
          <div className="pager">
            <button
              className="icon"
              aria-label="Previous page"
              disabled={page === 1}
              onClick={() => go(page - 1)}
            >
              <ChevronLeft />
            </button>
            <input
              aria-label="Page number"
              inputMode="numeric"
              value={input}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setInput(e.target.value.replace(/\D/g, '').slice(0, 10))}
              onBlur={() => go(Number(input) || page)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
              }}
            />
            <span>of {doc.pages}</span>
            <button
              className="icon"
              aria-label="Next page"
              disabled={page === doc.pages}
              onClick={() => go(page + 1)}
            >
              <ChevronRight />
            </button>
          </div>
        </div>
        {tool === 'ocr' && client.ocr ? (
          <OcrPanel
            {...{ doc, plan, job, page, go, output }}
            tools={client.ocr}
            cancel={() => client.cancel()}
            running={ocrRunning}
            setRunning={setRunning}
            close={() => toggle()}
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
              close={() => toggle()}
              reset={resetOutput}
              prepare={prepare}
              save={exportCopy}
              saved={!!output && savedId === output.id}
            />
          )
        )}
      </main>
    </>
  )
}
