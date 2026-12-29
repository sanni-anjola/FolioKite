import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  ALargeSmall,
  ChevronLeft,
  LoaderCircle,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  X,
} from 'lucide-react'
import type { Block, Picture, Reader } from '@foliokite/client'
import { reveal } from './reveal'
import type { Paper } from './layout'
import { canSpeak, pickVoice, sentences, useSpeech, useVoices, type Said } from './speech'
import './reader-mode.css'

type Figure = Extract<Block, { kind: 'figure' }>
type Shown = Exclude<Block, Figure> | (Figure & { url: string })
type PageText = { blocks: Block[]; failed?: boolean }
type Look = { size: number; serif: boolean; wide: boolean; voice: string; rate: number }
const usual: Look = { size: 20, serif: false, wide: false, voice: '', rate: 1 }
const sizes = [15, 17, 20, 23, 27, 32]
const rates = [0.75, 1, 1.25, 1.5, 2]
/** How many pages keep their pictures. */
const most = 40
const papers = [
  ['original', 'White'],
  ['sepia', 'Sepia'],
  ['night', 'Night'],
] as const

function remembered(): Look {
  try {
    const saved = JSON.parse(localStorage.reading) as Partial<Look>
    return {
      size: sizes.includes(saved.size!) ? saved.size! : usual.size,
      serif: !!saved.serif,
      wide: !!saved.wide,
      voice: String(saved.voice ?? ''),
      rate: rates.includes(saved.rate!) ? saved.rate! : 1,
    }
  } catch {
    return usual
  }
}

type Drawn = { box: Picture; url: string; photo: boolean }[]
/** What each page shows. A page hears only about itself, since a book can have
 * thousands of them. */
class Shelves {
  private readonly pages = new Map<number, { text?: PageText; figures?: Drawn; said?: Said }>()
  private readonly redraw = new Map<number, () => void>()
  get(n: number) {
    return this.pages.get(n)
  }
  set(n: number, next: { text?: PageText; figures?: Drawn; said?: Said }) {
    this.pages.set(n, { ...this.pages.get(n), ...next })
    this.redraw.get(n)?.()
  }
  listen(n: number, redraw: () => void) {
    this.redraw.set(n, redraw)
    return () => {
      this.redraw.delete(n)
    }
  }
}

/** Text with the sentence that is being read. */
function Words({ text, said }: { text: string; said?: Said }) {
  if (!said) return text
  return (
    <>
      {text.slice(0, said.from)}
      <mark className="spoken">{text.slice(said.from, said.to)}</mark>
      {text.slice(said.to)}
    </>
  )
}

const Section = memo(function Section({
  n,
  shelves,
  original,
  recognize,
}: {
  n: number
  shelves: Shelves
  original: (n: number) => void
  recognize?: () => void
}) {
  const page = useSyncExternalStore(
    useCallback((redraw) => shelves.listen(n, redraw), [n, shelves]),
    () => shelves.get(n),
  )
  const { text, figures, said } = page ?? {}
  const words = text?.blocks.some((b) => b.kind !== 'figure')
  const shown: (Shown & { index: number })[] = []
  text?.blocks.forEach((block, index) => {
    if (block.kind !== 'figure') shown.push({ ...block, index })
    else {
      const url = figures?.find((f) => f.box === block.box)?.url
      if (url) shown.push({ ...block, url, index })
    }
  })
  // Photos go in front of the first words below their middle.
  for (const { box, url, photo } of figures ?? []) {
    if (!photo) continue
    const middle = box.y + box.height / 2
    const place = shown.findIndex((b) => b.at > middle)
    const figure = { kind: 'figure', at: box.y, box, url, paper: false, index: -1 } as const
    shown.splice(place < 0 ? shown.length : place, 0, figure)
  }
  return (
    <section data-page={n} aria-label={'Page ' + n} className={text ? undefined : 'unread'}>
      <button
        className="pageMark"
        title="See this page as it is printed"
        onClick={() => original(n)}
      >
        {n}
      </button>
      {!text && (
        <p className="waiting">
          <LoaderCircle className="spin" />
        </p>
      )}
      {text?.failed && <p className="aside">This page can’t be shown as text.</p>}
      {text && !text.failed && !words && (
        <p className="aside">
          This page is a picture without text.
          {recognize && (
            <button className="textLink" onClick={recognize}>
              Recognize its text
            </button>
          )}
        </p>
      )}
      {shown.map((block) => {
        if (block.kind === 'figure')
          return (
            <figure
              key={'f' + block.box.y + block.box.x}
              className={block.paper ? 'printed' : undefined}
            >
              <img src={block.url} alt={'Picture from page ' + n} />
            </figure>
          )
        const now = said?.block === block.index ? said : undefined
        const words = <Words text={block.text} said={now} />
        if (block.kind === 'heading') {
          const Tag = (['h2', 'h3', 'h4'] as const)[block.level - 1]
          return (
            <Tag key={block.index} dir="auto">
              {words}
            </Tag>
          )
        }
        return (
          <p key={block.index} dir="auto" className={block.list ? 'point' : undefined}>
            {words}
          </p>
        )
      })}
    </section>
  )
})

export function ReaderMode({
  reader,
  name,
  page,
  pages,
  active,
  listen,
  note,
  close,
  paper,
  setPaper,
  recognize,
}: {
  reader: Reader
  name: string
  page: number
  pages: number
  /** Whether people can see and hear this file now. */
  active: boolean
  /** Start reading out at once. */
  listen: boolean
  /** The page that people have reached. */
  note: (page: number) => void
  close: (page: number) => void
  paper: Paper
  setPaper: (paper: Paper) => void
  recognize?: () => void
}) {
  const [look, setLook] = useState(remembered)
  const change = (next: Partial<Look>) => {
    const value = { ...look, ...next }
    localStorage.reading = JSON.stringify(value)
    setLook(value)
  }
  const [shelves] = useState(() => new Shelves())
  const [arrived, arrive] = useState(0)
  const scroller = useRef<HTMLDivElement>(null)
  const life = useRef<AbortController>(undefined)
  const wanted = useRef(new Map<number, Promise<PageText>>())
  /** Pages on show, with the pictures made for them. */
  const drawn = useRef(new Map<number, string[]>())
  const here = useRef(page)
  /** The page that is read out. */
  const reads = useRef(0)

  /** The words of a page alone, which is quick. */
  const words = useCallback(
    (n: number) => {
      life.current ??= new AbortController()
      const { signal } = life.current
      let text = wanted.current.get(n)
      if (!text) {
        text = reader.article(n, pages, signal).then(
          (blocks): PageText => ({ blocks }),
          (): PageText => ({ blocks: [], failed: true }),
        )
        wanted.current.set(n, text)
      }
      return text
    },
    [reader, pages],
  )
  /** Show a page with its pictures. */
  const load = useCallback(
    async (n: number) => {
      if (drawn.current.has(n)) return
      drawn.current.set(n, [])
      const value = await words(n)
      const signal = life.current?.signal
      if (!signal || signal.aborted) return
      const silent = !value.failed && !value.blocks.some((b) => b.kind !== 'figure')
      const show = () => {
        shelves.set(n, { text: value })
        if (reads.current === n) arrive((k) => k + 1)
      }
      // A page without text keeps its space until its picture is there.
      if (!silent) show()
      if (value.failed) return
      const boxes = silent
        ? [{ x: 0, y: 0, width: 1, height: 1 }]
        : value.blocks.flatMap((b) => (b.kind === 'figure' ? [b.box] : []))
      const list = await reader.clips(n, boxes, !silent, signal).catch(() => [])
      const urls = list.map((f) => f.url)
      if (signal.aborted) {
        for (const url of urls) URL.revokeObjectURL(url)
        return
      }
      drawn.current.set(n, urls)
      // Pictures far away give their memory back and load again when needed.
      const far = [...drawn.current.keys()]
        .sort((a, b) => Math.abs(b - here.current) - Math.abs(a - here.current))
        .slice(0, Math.max(0, drawn.current.size - most))
        .filter((k) => Math.abs(k - here.current) > most / 4)
      for (const k of far) {
        for (const url of drawn.current.get(k)!) URL.revokeObjectURL(url)
        drawn.current.delete(k)
        shelves.set(k, { figures: undefined })
      }
      // The page itself is the only thing to show on a page without text.
      if (silent) show()
      if (!far.includes(n))
        shelves.set(n, { figures: silent ? list.map((f) => ({ ...f, photo: true })) : list })
    },
    [reader, words],
  )
  useEffect(() => {
    // React runs effects twice while developing, so start over each time.
    life.current ??= new AbortController()
    return () => {
      life.current?.abort()
      life.current = undefined
      wanted.current.clear()
      for (const list of drawn.current.values()) for (const url of list) URL.revokeObjectURL(url)
      drawn.current.clear()
    }
  }, [])

  const [current, setCurrent] = useState(page)
  /** The page at a height in the text. */
  const pageAt = (line: number) => {
    const list = scroller.current!.querySelectorAll<HTMLElement>('section')
    let low = 0
    for (let high = list.length - 1; low < high;) {
      const middle = (low + high + 1) >> 1
      if (list[middle].offsetTop <= line) low = middle
      else high = middle - 1
    }
    return low + 1
  }
  /** Find the page people read, once everything has its place. */
  const settled = () => {
    const root = scroller.current!
    const n = pageAt(root.scrollTop + root.clientHeight * 0.35)
    if (n !== here.current) {
      here.current = n
      setCurrent(n)
      note(n)
    }
    hold()
  }
  const scrolled = () => {
    const root = scroller.current!
    // After a change in height, the observer below still needs the old place.
    // Its own moves are no reason to look for a new one.
    const { height, top } = anchor.current ?? {}
    if (height === root.scrollHeight && Math.abs(root.scrollTop - top!) > 1) settled()
  }
  /** The paragraph at the top of the window, and how far below the edge it and
   * its page start. */
  const anchor = useRef<{
    el: Element
    section: Element
    gap: number
    start: number
    height: number
    top: number
  }>(undefined)
  const offset = (el: Element) => {
    const root = scroller.current!
    return el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop
  }
  const hold = () => {
    const root = scroller.current!
    const section = root.querySelector('section[data-page="' + pageAt(root.scrollTop + 61) + '"]')!
    const top = root.getBoundingClientRect().top
    const el =
      [...section.querySelectorAll('p, h2, h3, h4, figure')].find(
        (el) => el.getBoundingClientRect().top >= top - 4,
      ) ?? section
    anchor.current = {
      el,
      section,
      gap: offset(el) - root.scrollTop,
      start: offset(section) - root.scrollTop,
      height: root.scrollHeight,
      top: root.scrollTop,
    }
  }

  useLayoutEffect(() => {
    const root = scroller.current!
    const section = (n: number) => root.querySelector<HTMLElement>('section[data-page="' + n + '"]')
    root.scrollTop = here.current > 1 ? section(here.current)!.offsetTop - 60 : 0
    root.focus({ preventScroll: true })
    hold()
    void load(here.current)
    const near = new IntersectionObserver(
      (entries) => {
        for (const { isIntersecting, target } of entries)
          if (isIntersecting) void load(Number((target as HTMLElement).dataset.page))
      },
      { root, rootMargin: '1200px 0px' },
    )
    // Text that loads or grows above must not push the words people read.
    const article = root.firstElementChild as HTMLElement
    const grown = new ResizeObserver(() => {
      const held = anchor.current
      if (held) {
        // Keep what people scrolled meanwhile. At the end of a text that became
        // shorter, the system has moved the view, and that doesn't count.
        let moved = root.scrollTop - held.top
        if (moved < 0 && root.scrollTop >= root.scrollHeight - root.clientHeight - 1) moved = 0
        const here = held.el.isConnected
        const to = offset(here ? held.el : held.section) - (here ? held.gap : held.start) + moved
        root.scrollTop = to
        // Too short for now. Try again when more text has come.
        if (to - root.scrollTop > 1) {
          held.height = root.scrollHeight
          held.top = root.scrollTop
          return
        }
      }
      settled()
    })
    grown.observe(article)
    for (const el of root.querySelectorAll('section')) near.observe(el)
    return () => {
      near.disconnect()
      grown.disconnect()
    }
  }, [load])

  const voices = useVoices()
  const voice = pickVoice(voices, look.voice)
  const parts = async (n: number) => {
    const { blocks } = await words(n)
    return blocks.flatMap((b, block) =>
      b.kind === 'figure'
        ? []
        : sentences(b.text).map(({ from, to }) => ({
            page: n,
            block,
            from,
            to,
            text: b.text.slice(from, to),
          })),
    )
  }
  const speech = useSpeech({ parts, pages, voice, rate: look.rate })
  const { said } = speech
  useLayoutEffect(() => {
    if (reads.current !== said?.page) shelves.set(reads.current, { said: undefined })
    reads.current = said?.page ?? 0
    if (said) shelves.set(said.page, { said })
  }, [said])
  const [player, showPlayer] = useState(listen)
  const started = useRef(false)
  useEffect(() => {
    if (!listen || !voice || started.current) return
    started.current = true
    speech.start(here.current)
  }, [listen, voice])
  useEffect(() => {
    if (!active) speech.pause()
  }, [active])
  useEffect(() => {
    const root = scroller.current!
    const mark = root.querySelector('.spoken')
    if (!mark) return
    const at = mark.getBoundingClientRect()
    const box = root.getBoundingClientRect()
    if (at.top < box.top + 70 || at.bottom > box.bottom - 110) reveal(mark, 'center')
  }, [said, arrived])

  const latest = useRef({ close, recognize })
  latest.current = { close, recognize }
  // The same functions every time, so that only pages that change are drawn.
  const original = useCallback((n: number) => latest.current.close(n), [])
  const scan = useCallback(() => latest.current.recognize?.(), [])
  const back = () => {
    speech.stop()
    close(here.current)
  }
  const canScan = !!recognize
  const sections = useMemo(
    () =>
      Array.from({ length: pages }, (_, i) => (
        <Section
          key={i}
          n={i + 1}
          shelves={shelves}
          original={original}
          recognize={canScan ? scan : undefined}
        />
      )),
    [pages, canScan],
  )
  const step = sizes.indexOf(look.size)
  const silent = !canSpeak()
    ? 'This system can’t read aloud.'
    : !voices.length
      ? 'Install a voice in your system settings to listen.'
      : undefined
  return (
    <div
      className="readerMode"
      data-paper={paper}
      role="region"
      aria-label="Reader"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        back()
      }}
    >
      <header>
        <button className="toolBtn" onClick={back}>
          <ChevronLeft />
          Original pages
        </button>
        <span className="readerPlace">
          <strong>{name}</strong>
          <small>
            Page {current} of {pages}
          </small>
        </span>
        {player && !silent ? (
          <div className="player" role="group" aria-label="Read aloud">
            <button className="icon" aria-label="Previous sentence" onClick={() => speech.step(-1)}>
              <SkipBack />
            </button>
            <button
              className="icon play"
              aria-label={speech.playing ? 'Pause' : 'Play'}
              onClick={() => (speech.ended ? speech.start(1) : speech.toggle(here.current))}
            >
              {speech.playing ? <Pause /> : <Play />}
            </button>
            <button className="icon" aria-label="Next sentence" onClick={() => speech.step(1)}>
              <SkipForward />
            </button>
            <select
              aria-label="Speed"
              value={look.rate}
              onChange={(e) => change({ rate: Number(e.target.value) })}
            >
              {rates.map((r) => (
                <option key={r} value={r}>
                  {r}×
                </option>
              ))}
            </select>
            <select
              aria-label="Voice"
              value={voice?.voiceURI}
              onChange={(e) => change({ voice: e.target.value })}
            >
              {voices.map((v) => (
                <option key={v.voiceURI} value={v.voiceURI}>
                  {v.name} · {v.lang}
                </option>
              ))}
            </select>
            <button
              className="icon"
              aria-label="Stop listening"
              onClick={() => {
                speech.stop()
                showPlayer(false)
              }}
            >
              <X />
            </button>
          </div>
        ) : (
          <button
            className="toolBtn listen"
            disabled={!!silent}
            title={silent}
            onClick={() => {
              showPlayer(true)
              speech.start(here.current)
            }}
          >
            <Volume2 />
            Listen
          </button>
        )}
      </header>
      {speech.silent && (
        <p className="nothingToRead" role="status">
          There is no text to read on the pages from here.
          {recognize && (
            <button className="textLink" onClick={recognize}>
              Recognize the text first
            </button>
          )}
        </p>
      )}
      <div className="readerScroll" ref={scroller} tabIndex={0} onScroll={scrolled}>
        <article
          className={(look.serif ? 'serif' : '') + (look.wide ? ' wide' : '')}
          style={{ fontSize: look.size }}
        >
          {sections}
        </article>
      </div>
      <div className="readerLook" role="group" aria-label="Text style">
        <button
          className="icon"
          aria-label="Smaller text"
          disabled={step === 0}
          onClick={() => change({ size: sizes[step - 1] })}
        >
          <ALargeSmall className="small" />
        </button>
        <button
          className="icon"
          aria-label="Larger text"
          disabled={step === sizes.length - 1}
          onClick={() => change({ size: sizes[step + 1] })}
        >
          <ALargeSmall />
        </button>
        <span className="divider" />
        <button
          aria-pressed={look.serif}
          aria-label="Serif letters"
          onClick={() => change({ serif: !look.serif })}
        >
          {look.serif ? 'Serif' : 'Sans'}
        </button>
        <button
          aria-pressed={look.wide}
          aria-label="Wide lines"
          onClick={() => change({ wide: !look.wide })}
        >
          {look.wide ? 'Wide' : 'Narrow'}
        </button>
        <span className="divider" />
        {papers.map(([id, name]) => (
          <button
            key={id}
            className="swatch"
            data-color={id}
            aria-label={name + ' background'}
            title={name}
            aria-pressed={paper === id}
            onClick={() => setPaper(id)}
          >
            <i />
          </button>
        ))}
      </div>
    </div>
  )
}
