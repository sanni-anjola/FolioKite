import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, ScanText, X } from 'lucide-react'
import type { DocumentInfo, OcrSummary, OcrTools, Output, Rotation, Word } from '@foliokite/client'
import { ranges } from './pages'
import { size } from './App'
import './ocr.css'

interface Props {
  doc: DocumentInfo
  tools: OcrTools
  plan: Rotation
  page: number
  go: (page: number) => void
  running: boolean
  setRunning: (value: boolean) => void
  job: (stage: string, action: () => Promise<void>) => Promise<void>
  cancel: () => void
  close: () => void
  output?: Output
  onResult: (output: Output) => void
  highlight: (word: Word) => void
  save: () => void
  saved: boolean
}

function Transcript({
  tools,
  id,
  page,
  highlight,
}: Pick<Props, 'tools' | 'page' | 'highlight'> & { id: number }) {
  const [words, setWords] = useState<Word[]>()
  const [failed, setFailed] = useState(false)
  const [selected, select] = useState<number>()
  useEffect(() => {
    let active = true
    tools.words(id, page).then(
      (w) => {
        if (active) setWords(w)
      },
      () => {
        if (active) setFailed(true)
      },
    )
    return () => {
      active = false
    }
  }, [tools, id, page])
  if (failed) return <p>Couldn’t load the transcript for this page.</p>
  if (!words) return <p>Loading text…</p>
  if (!words.length) return <p>Page {page} was outside the selection.</p>
  return (
    <>
      <p>Choose a word to locate it on the scan. Verify names, numbers and words marked in gold.</p>
      <div className="ocrWords" aria-label="Recognized text">
        {words.map((word, i) => (
          <span key={i}>
            {i > 0 && words[i - 1].line !== word.line && <br />}
            <button
              title={'Recognition confidence ' + word.confidence + '%'}
              className={word.confidence < 80 ? 'unsure' : ''}
              aria-pressed={selected === i}
              onClick={() => {
                select(i)
                highlight(word)
              }}
            >
              {word.text}
            </button>{' '}
          </span>
        ))}
      </div>
    </>
  )
}

const pagesLabel = (n: number) => n + (n === 1 ? ' page' : ' pages')
export function OcrPanel({
  doc,
  tools,
  plan,
  page,
  go,
  running,
  setRunning,
  job,
  cancel,
  close,
  output,
  onResult,
  highlight,
  save,
  saved,
}: Props) {
  const current = useRef(page)
  current.current = page
  const [scope, setScope] = useState('All pages')
  const [input, setInput] = useState('')
  const [summary, setSummary] = useState<OcrSummary>()
  const [stopping, stop] = useState(false)
  const [status, setStatus] = useState({ done: 0, total: 0, stage: '', start: 0 })
  const [elapsed, tick] = useState(0)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => tick(Math.floor((Date.now() - status.start) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [running, status.start])
  const selection = useMemo(() => {
    if (scope !== 'Range') return {}
    try {
      const numbers = [...new Set(ranges(input, doc.pages).flat())]
        .sort((a, b) => a - b)
        .map((n) => n + 1)
      return { numbers }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [scope, input, doc.pages])
  function start() {
    void job('', async () => {
      const numbers =
        selection.numbers ??
        (scope === 'This page' ? [page] : Array.from({ length: doc.pages }, (_, i) => i + 1))
      const start = Date.now()
      setSummary(undefined)
      setRunning(true)
      stop(false)
      tick(0)
      const progress = (done: number, stage: string) =>
        setStatus({ done, total: numbers.length, stage, start })
      progress(0, 'Preparing pages')
      try {
        const result = await tools.run(doc.id, plan, numbers, progress)
        setSummary(result.summary)
        if (result.output) {
          onResult(result.output)
          if (
            current.current === page &&
            (!numbers.includes(page) ||
              result.summary.existing.includes(page) ||
              result.summary.empty.includes(page))
          ) {
            const skipped = new Set([...result.summary.existing, ...result.summary.empty])
            go(numbers.find((n) => !skipped.has(n)) ?? page)
          }
        }
      } finally {
        setRunning(false)
      }
    })
  }
  // Hard-to-read pages, then pages without text, then the rest. Worst first.
  const review = useMemo(
    () =>
      summary
        ? [
            ...summary.uncertain.slice(0, summary.unclear),
            ...summary.empty,
            ...summary.uncertain.slice(summary.unclear),
          ]
        : [],
    [summary],
  )
  return (
    <section className="sizePanel ocrPanel" aria-label="OCR">
      <div className="row">
        <h2>{output ? 'Review text' : 'Recognize text'}</h2>
        <button className="icon" aria-label="Close OCR" disabled={running} onClick={close}>
          <X />
        </button>
      </div>
      {running ? (
        <div role="status">
          <strong>{stopping ? 'Stopping OCR…' : status.stage}</strong>
          <progress value={status.done} max={status.total} />
          <small>
            {status.done} of {status.total} complete · {Math.floor(elapsed / 60)}m {elapsed % 60}s
          </small>
          <p>You can keep browsing the PDF while FolioKite works.</p>
          <button
            className="ocrLink"
            disabled={stopping}
            onClick={() => {
              stop(true)
              cancel()
            }}
          >
            Cancel OCR
          </button>
        </div>
      ) : (
        <>
          {summary && (
            <div className="ocrReport" role="status">
              <strong>
                {output ? (
                  <>
                    <CheckCircle2 /> {summary.words.toLocaleString()} words ·{' '}
                    {pagesLabel(summary.added)}
                  </>
                ) : summary.empty.length ? (
                  'No new text found'
                ) : (
                  'Already searchable'
                )}
              </strong>
              {!!summary.existing.length && (
                <small>{pagesLabel(summary.existing.length)} already had text.</small>
              )}
              {!!summary.empty.length && (
                <small>No text recognized on {pagesLabel(summary.empty.length)}.</small>
              )}
              {output && !!summary.unclear && (
                <small>{pagesLabel(summary.unclear)} hard to read. Compare with the scan.</small>
              )}
              {output && !!summary.uncertain.length && (
                <small>
                  {pagesLabel(summary.uncertain.length)} with less certain words, marked in gold.
                </small>
              )}
              {output && !!review.length && (
                <button
                  className="ocrLink"
                  onClick={() => go(review[(review.indexOf(page) + 1) % review.length])}
                >
                  Next page to check <ChevronRight />
                </button>
              )}
            </div>
          )}
          {output && summary ? (
            <>
              <button className="primary" onClick={save}>
                {saved ? 'Save another copy' : 'Save searchable copy'}
              </button>
              <small>
                {saved ? 'Saved · ' : ''}
                {size(output.bytes)} · Original scan quality
              </small>
              <h3>Page {page}</h3>
              {summary.existing.includes(page) ? (
                <p>Existing text preserved. OCR skipped this page.</p>
              ) : summary.empty.includes(page) ? (
                <p>No text recognized. Check the original scan.</p>
              ) : (
                <Transcript key={page} id={output.id} {...{ tools, page, highlight }} />
              )}
            </>
          ) : (
            <>
              <p>
                Add searchable, selectable text to a copy of your PDF. Your original images and
                layout stay intact.
              </p>
              <h3>Pages to recognize</h3>
              <div className="scope">
                {['All pages', 'This page', 'Range'].map((label) => (
                  <button
                    key={label}
                    aria-pressed={scope === label}
                    onClick={() => {
                      setScope(label)
                      setSummary(undefined)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {scope === 'Range' && (
                <div className="fields">
                  <input
                    aria-label="OCR page range"
                    placeholder="1–5, 9, 12–20"
                    value={input}
                    onChange={(e) => {
                      setInput(e.target.value)
                      setSummary(undefined)
                    }}
                  />
                </div>
              )}
              <small>
                {scope === 'Range'
                  ? (selection.error ?? pagesLabel(selection.numbers!.length))
                  : scope === 'This page'
                    ? 'Page ' + page
                    : pagesLabel(doc.pages)}
              </small>
              <div className="ocrReport">
                <strong>English · On this device</strong>
                <small>
                  Best for printed text. Pages with selectable text are skipped, even if they also
                  contain scans.
                </small>
              </div>
              <button className="primary" disabled={!!selection.error} onClick={start}>
                <ScanText />
                Run OCR
              </button>
            </>
          )}
        </>
      )}
    </section>
  )
}
