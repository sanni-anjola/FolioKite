import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import type { PageBox } from '@foliokite/client'

export type Fit = 'width' | 'height' | 'page'
export type View = {
  /** Undefined when the reader chose a zoom of their own. */
  fit?: Fit
  /** 1 shows a page at its printed size. */
  zoom: number
  columns: 1 | 2 | 4
  /** With two pages, whether page 1 stands alone like the cover of a book. */
  cover: boolean
  /** One row at a time instead of one long scroll. */
  paged: boolean
}
/** The color of the pages on screen. Files and prints keep their own colors. */
export type Paper = 'original' | 'sepia' | 'night'
export const firstView: View = { fit: 'page', zoom: 1, columns: 1, cover: true, paged: false }

/** CSS pixels in a PDF point at 100%. */
export const actual = 96 / 72
export const minZoom = 0.25
export const maxZoom = 4
const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]
export const nextZoom = (zoom: number, direction: 1 | -1) =>
  direction > 0
    ? (steps.find((s) => s > zoom * 1.01) ?? maxZoom)
    : (steps.filter((s) => s < zoom * 0.99).at(-1) ?? minZoom)
export const clampZoom = (zoom: number) => Math.min(maxZoom, Math.max(minZoom, zoom))

// Space around the pages. The controls float over the bottom of the last one.
const gap = 20
const gutter = 14
const bottom = 76
const letter: PageBox = { width: 612, height: 792 }

export type Rect = { n: number; x: number; y: number; width: number; height: number }

export function useStage(ref: RefObject<HTMLDivElement | null>) {
  const [box, setBox] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const el = ref.current!
    // The outer height ignores a horizontal scroll bar. Fitting to the inner
    // height would let that bar appear and disappear forever.
    const read = () =>
      setBox((old) =>
        old.width === el.clientWidth && old.height === el.offsetHeight
          ? old
          : { width: el.clientWidth, height: el.offsetHeight },
      )
    const observer = new ResizeObserver(read)
    observer.observe(el)
    read()
    return () => observer.disconnect()
  }, [ref])
  return box
}

/** Page sizes in points. Pages that were never drawn borrow the first known size. */
export function usePageSizes(key: unknown) {
  const [known, setKnown] = useState({ sizes: new Map<number, PageBox>(), typical: letter })
  useEffect(() => setKnown({ sizes: new Map(), typical: letter }), [key])
  const measured = useCallback((n: number, { width, height }: PageBox) => {
    setKnown((old) => {
      const last = old.sizes.get(n)
      if (last?.width === width && last.height === height) return old
      const sizes = new Map(old.sizes)
      if (sizes.size >= 1024) sizes.delete(sizes.keys().next().value!)
      const typical = old.sizes.size ? old.typical : { width, height }
      return { sizes: sizes.set(n, { width, height }), typical }
    })
  }, [])
  return { known, measured }
}
type Known = ReturnType<typeof usePageSizes>['known']

export function arrange(pages: number, view: View) {
  const columns = Math.min(view.columns, pages)
  const lead = columns === 2 && view.cover ? 1 : 0
  return {
    columns,
    lead,
    rows: Math.floor((pages - 1 + lead) / columns) + 1,
    row: (n: number) => Math.floor((n - 1 + lead) / columns),
    first: (row: number) => Math.max(1, row * columns + 1 - lead),
    last: (row: number) => Math.min(pages, (row + 1) * columns - lead),
  }
}

/** Where every page goes for the current view, and how large it is drawn. */
export function useGeometry(
  box: { width: number; height: number },
  pages: number,
  view: View,
  known: Known,
  turns: (n: number) => number,
  // Anything that changes what turns() returns.
  turnKey: unknown,
) {
  return useMemo(() => {
    const plan = arrange(pages, view)
    const { columns } = plan
    const margin = box.width < 520 ? 12 : 24
    const wide = Math.max(80, box.width - margin * 2 - (columns - 1) * gutter)
    const tall = Math.max(80, box.height - gap - bottom)
    const turned = (n: number, size = known.sizes.get(n) ?? known.typical) =>
      turns(n) % 2 ? { width: size.height, height: size.width } : size
    const scaleOf = (width: number, height: number) => {
      const across = wide / (columns * width)
      const down = tall / height
      const scale = !view.fit
        ? view.zoom * actual
        : view.fit === 'width'
          ? across
          : view.fit === 'height'
            ? down
            : Math.min(across, down)
      return Math.min(scale, 24000 / Math.max(width, height))
    }
    const measure = (row: number) => {
      let width = 0,
        height = 0
      for (let n = plan.first(row), last = plan.last(row); n <= last; n++) {
        const size = turned(n)
        width = Math.max(width, size.width)
        height = Math.max(height, size.height)
      }
      const scale = scaleOf(width, height)
      return { scale, cell: width * scale, height: height * scale }
    }
    return {
      ...plan,
      paged: view.paged,
      margin,
      rowHeight: (row: number) => measure(row).height,
      rowWidth: (row: number) => measure(row).cell * columns + (columns - 1) * gutter,
      /** Pixels in a point for a page, using its own size when it is new. */
      scale(n: number, size?: PageBox) {
        if (known.sizes.has(n) || !size) return measure(plan.row(n)).scale
        const own = turned(n, size)
        return scaleOf(own.width, own.height)
      },
      /** Positions from the middle and the top of the row. */
      cells(row: number): Rect[] {
        const { scale, cell, height } = measure(row)
        const full = cell * columns + (columns - 1) * gutter
        const list: Rect[] = []
        for (let n = plan.first(row), last = plan.last(row); n <= last; n++) {
          const size = turned(n)
          const w = size.width * scale,
            h = size.height * scale
          const column = (n - 1 + plan.lead) % columns
          // Facing pages meet in the middle, as they do in a book.
          const slack = (cell - w) * (columns === 2 ? 1 - column : 0.5)
          list.push({
            n,
            x: -full / 2 + column * (cell + gutter) + slack,
            y: (height - h) / 2,
            width: w,
            height: h,
          })
        }
        return list
      },
    }
  }, [box.width, box.height, pages, view, known, turnKey])
}
export type Geometry = ReturnType<typeof useGeometry>

type Layout = {
  first: number
  last: number
  width: number
  height: number
  start: (row: number) => number
  at: (y: number) => number
  rect: (n: number) => Rect | undefined
  rects: (row: number) => Rect[]
}

// A prefix table of row heights keeps a mixed-size PDF stable while scrolling.
// Browsers limit how tall a scrolling surface can be, so it covers the rows
// around the current one and moves on in blocks. A distant jump never needs
// the size of every page before it.
function useLayout(geometry: Geometry, box: { width: number; height: number }, row: number) {
  return useMemo((): Layout => {
    let first = row,
      last = row
    let before = 0,
      after = 0
    if (!geometry.paged) {
      while (first > 0 && before < 7_000_000 && row - first < 20000)
        before += geometry.rowHeight(--first) + gap
      while (last < geometry.rows - 1 && after < 7_000_000 && last - row < 20000)
        after += geometry.rowHeight(++last) + gap
    }
    const offsets = new Float64Array(last - first + 2)
    let widest = 0
    for (let r = first; r <= last; r++) {
      offsets[r - first + 1] = offsets[r - first] + geometry.rowHeight(r) + gap
      widest = Math.max(widest, geometry.rowWidth(r))
    }
    const total = gap + offsets[last - first + 1] - gap + bottom
    const spare = Math.max(0, box.height - total) / 2
    const width = Math.max(box.width, widest + geometry.margin * 2)
    const start = (r: number) => gap + spare + offsets[r - first]
    const rects = (r: number) =>
      geometry.cells(r).map((cell) => ({ ...cell, x: width / 2 + cell.x, y: start(r) + cell.y }))
    return {
      first,
      last,
      width,
      height: total + spare,
      start,
      rects,
      at(y) {
        let lo = first,
          hi = last
        while (lo < hi) {
          const middle = Math.floor((lo + hi) / 2)
          if (start(middle + 1) - gap / 2 <= y) lo = middle + 1
          else hi = middle
        }
        return lo
      },
      rect(n) {
        const r = geometry.row(n)
        return r < first || r > last ? undefined : rects(r).find((cell) => cell.n === n)
      },
    }
  }, [geometry, box.width, box.height, row])
}

/** The place in the window that a zoom keeps still. */
export type Hold = { x: number; y: number }

export function useReadingPosition({
  stage,
  box,
  geometry,
  view,
  mode,
  page,
  jump,
  land,
  change,
}: {
  stage: RefObject<HTMLDivElement | null>
  box: { width: number; height: number }
  geometry: Geometry
  view: View
  /** Changes when the reader picks another view, as opposed to another zoom. */
  mode: number
  page: number
  /** Changes on every jump to a page. */
  jump: number
  /** How far down the page a jump lands, or undefined for its top. */
  land: () => number | undefined
  change: (n: number) => void
}) {
  const row = geometry.row(page)
  const center = view.paged ? row : Math.min(geometry.rows - 1, Math.floor(row / 64) * 64)
  const layout = useLayout(geometry, box, center)
  const position = useRef({ top: 0, left: 0 })
  const settled = useRef(NaN)
  const hold = useRef<Hold>(undefined)
  const previous = useRef({ layout, jump, mode, zoom: view.zoom, fit: view.fit, box })
  const [range, setRange] = useState<[number, number]>([0, 0])
  const look = (top: number, height: number) => {
    // at() splits rows in the middle of a gap. A gap alone shows no page.
    const edge = gap / 2 + 0.5
    const next: [number, number] = [layout.at(top + edge), layout.at(top + height - edge)]
    setRange((old) => (old[0] === next[0] && old[1] === next[1] ? old : next))
  }
  // Every change of layout comes through here, whatever caused it: a zoom, a
  // panel opening, a new window size or a page that turned out to be larger.
  useLayoutEffect(() => {
    const el = stage.current
    if (!el || !el.clientHeight) return
    const old = previous.current
    previous.current = { layout, jump, mode, zoom: view.zoom, fit: view.fit, box }
    const now = layout.rect(page)!
    const { clientHeight, clientWidth } = el
    // The browser may already have moved to fit a shorter surface, so work
    // from the last position rather than from the element.
    const { top: oldTop, left: oldLeft } = position.current
    const was = old.layout.rect(page)
    const middle = (layout.width - clientWidth) / 2
    let top = layout.start(geometry.row(page)) - gap
    let left = middle
    const zoomed = view.zoom !== old.zoom || view.fit !== old.fit
    if (old.jump !== jump) {
      const down = land()
      if (down !== undefined) top = now.y + down * now.height - 24
      if (was) left += oldLeft - (old.layout.width - clientWidth) / 2
    } else if (was && old.mode !== mode) {
      const through = oldTop - was.y
      if (geometry.rowHeight(geometry.row(page)) > clientHeight - gap && through > 0)
        top = now.y + (through / was.height) * now.height
    } else if (was && zoomed) {
      const inside = (value: number, from: number, size: number, limit: number) =>
        Math.min(Math.max(value, Math.max(from, 0)), Math.min(from + size, limit))
      const at = hold.current
      let anchor = was,
        moved = now
      if (at) {
        // A pinch belongs to the page under the pointer.
        const near = old.layout
          .rects(old.layout.at(oldTop + at.y))
          .find((r) => oldLeft + at.x <= r.x + r.width + gutter / 2)
        const same = near && layout.rect(near.n)
        if (near && same) [anchor, moved] = [near, same]
      }
      const x = at?.x ?? inside(clientWidth / 2, was.x - oldLeft, was.width, clientWidth)
      const y = at?.y ?? inside(clientHeight / 2, was.y - oldTop, was.height, clientHeight)
      top = moved.y + ((oldTop + y - anchor.y) / anchor.height) * moved.height - y
      left = moved.x + ((oldLeft + x - anchor.x) / anchor.width) * moved.width - x
    } else if (was) {
      const through = oldTop - was.y
      top = now.y + (through > 0 ? (through / was.height) * now.height : through)
      left += ((oldLeft + old.box.width / 2 - old.layout.width / 2) * now.width) / (was.width || 1)
    }
    hold.current = undefined
    el.scrollTop = top
    el.scrollLeft = left
    position.current = { top: el.scrollTop, left: el.scrollLeft }
    settled.current = el.scrollTop
    look(el.scrollTop, clientHeight)
  }, [layout, jump, mode, stage])
  const scroll = () => {
    const el = stage.current!
    // The window changed and the new layout is on its way. This scroll came
    // from the browser, not from the reader.
    if (el.clientWidth !== box.width || el.offsetHeight !== box.height) return
    const top = el.scrollTop
    position.current = { top, left: el.scrollLeft }
    look(top, el.clientHeight)
    if (Math.abs(top - settled.current) < 1.5) return
    settled.current = NaN
    if (view.paged) return
    // Read a little above the middle, sliding to the edges at either end so
    // that the first and last rows can both become current.
    const rest = Math.max(0, el.scrollHeight - el.clientHeight - top)
    const usual = el.clientHeight * 0.45
    const short = el.scrollHeight - el.clientHeight < el.clientHeight
    const line = short
      ? (el.clientHeight * top) / Math.max(1, top + rest)
      : top < usual
        ? top
        : rest < el.clientHeight - usual
          ? el.clientHeight - rest
          : usual
    const r = layout.at(top + line)
    if (r !== row) change(geometry.first(r))
  }
  const from = Math.min(Math.max(range[0], layout.first), layout.last)
  const to = Math.min(Math.max(range[1], from), layout.last)
  const shown: Rect[] = []
  if (box.width) for (let r = from; r <= to; r++) shown.push(...layout.rects(r))
  return {
    scroll,
    layout,
    shown,
    keep(at?: Hold) {
      hold.current = at
    },
  }
}
